// harness-test-tier: integration
import { waitForDurableValue } from "../../../tools/fixtures/event-arrival.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { connect, createServer } from "node:tls";
import { createServer as createNetServer, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { reviewDispatchDiagnostic } from "@harness-anything/application/internal/queries/review-dispatch-failure-read.ts";
import { sha256Bytes, type LedgerCutIdentity } from "@harness-anything/kernel";
import { parseThinCommand } from "@harness-anything/cli/internal/cli/thin-command";
import { parseDaemonReadResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import { digestId } from "../src/daemon-host/fleet/center-transport.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import {
  readFleetRepositoryMetadataClient,
  runFleetWriteClient,
  runFleetTaskCommandClient,
  openPeer,
  readFleetOperationalClient,
  type FleetWriteClientOptions,
} from "../src/daemon-host/fleet/peer.ts";
import { signInAt } from "./keycloak.fixtures.ts";
import {
  FleetUtf8LineDecoder,
  parseFleetFrame,
  serializeFleetFrame,
  type FleetFrameV1,
} from "../src/daemon-host/fleet/command-protocol.ts";
import { fleetFixture, rawPeer, replicaQuota, splitWrite, waitForReceiptCommit } from "./fleet-tls-session.fixture.ts";
import { readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { fleetMirrorCutFile, locateFleetMirrorView } from "../src/daemon-host/fleet-edge-mirror.ts";
import { FleetEndpointSelector } from "../src/daemon-host/fleet/fleet-endpoints.ts";
import { runFleetEdgeRetry } from "../src/daemon-host/fleet-edge-write.ts";
import { runFleetReplicaSync, waitForFleetReplicaSequence } from "../src/daemon-host/fleet/replica-sync.ts";
import { catchUpReplica } from "./replica-catch-up.fixture.ts";
import { lifecycleReadFor } from "./dispatch-lifecycle-read.fixtures.ts";
type RoundTripOptions = FleetWriteClientOptions & { readonly viewRoot: string };
test("Fleet sessions stay connected across build identities and return an upgrade warning", async (t) => {
  const fixture = await fleetFixture(t);
  t.after(() => fixture.close());
  const center = await fixture.center(),
    peer = await rawPeer(fixture.track, center.port, fixture.cert, fixture.subject.nodeId, "machine-secret", {
      buildCommit: "0".repeat(40),
    });
  assert.equal(peer.centerBuildCommit, daemonBuildStamp().commit);
  assert.match(peer.versionWarning ?? "", /build differs/u);
  assert.match(peer.versionWarning ?? "", /ha edge upgrade/u);
  assert.ok(center.status().versionWarnings.some((warning) => warning.includes("ha edge upgrade")));
  // Host status reads these warnings too; consulting host status here would recurse in a real host.
  const status = t.mock.method(fixture.host, "status", () => {
    assert.fail("version warnings must read repository associations without re-entering host status");
  });
  const warnings = center.versionWarnings();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, new RegExp(`node=${fixture.subject.nodeId} role=edge repoIds=unknown`, "u"));
  assert.deepEqual(center.versionWarnings("unrelated-repository"), []);
  status.mock.restore();
});
test("Fleet preserves structured dispatch and expired personal-token failures across build drift", async (t) => {
  const fixture = await fleetFixture(t);
  t.after(() => fixture.close());
  let failure: Error = new Error("unexpected handler error");
  Object.defineProperty(fixture.host, "read", {
    value: async () => {
      throw failure;
    },
  });
  const center = await fixture.center(),
    peer = await rawPeer(fixture.track, center.port, fixture.cert, fixture.subject.nodeId, "machine-secret", {
      buildCommit: "0".repeat(40),
    });
  for (const [code, message] of [
    ["edge_default_branch_behind", "Edge main is behind center; run git merge --ff-only origin/main."],
    ["human_confirmation_required", "Personal Keycloak access token or session has expired; sign in again."],
  ]) {
    failure = Object.assign(new Error(message), { code });
    const response = await peer.request({
      schema: "fleet.operational.read/v1",
      messageId: `failure-${code}`,
      repoId: fixture.subject.repoId,
      method: "repo.task.dispatches",
      payload: { taskId: fixture.subject.taskId },
    });
    assert.equal(response.schema, "fleet.error/v1");
    if (response.schema !== "fleet.error/v1") throw new Error(JSON.stringify(response));
    assert.equal(response.code, code, JSON.stringify(response));
    assert.equal(response.message, message);
  }
  failure = new Error("uncoded failure stays visible");
  const unexpected = await peer.request({
    schema: "fleet.operational.read/v1",
    messageId: "uncoded-error",
    repoId: fixture.subject.repoId,
    method: "repo.task.dispatches",
    payload: { taskId: fixture.subject.taskId },
  });
  assert.equal(unexpected.schema, "fleet.error/v1");
  if (unexpected.schema !== "fleet.error/v1") throw new Error(JSON.stringify(unexpected));
  assert.equal(unexpected.code, "handler_failed");
  assert.equal(unexpected.message, failure.message);
});
test("incompatible Fleet hello rejects with the actual node and center builds and upgrade command", async (t) => {
  const fixture = await fleetFixture(t);
  t.after(() => fixture.close());
  const center = await fixture.center(),
    edgeBuild = "0".repeat(40),
    socket = connect({ host: "127.0.0.1", port: center.port, ca: fixture.cert, servername: "localhost" });
  fixture.track(() => socket.destroy());
  await once(socket, "secureConnect");
  const lines = createInterface({ input: socket });
  t.after(() => lines.close());
  const response = once(lines, "line");
  socket.write(
    serializeFleetFrame({
      schema: "fleet.session.hello/v1",
      messageId: "unsupported-protocol",
      protocolVersion: { major: 2, minor: 0 },
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      buildCommit: edgeBuild,
    }),
  );
  const [line] = await response,
    frame = parseFleetFrame(line);
  assert.equal(frame.schema, "fleet.error/v1");
  if (frame.schema !== "fleet.error/v1") throw new Error(JSON.stringify(frame));
  assert.equal(frame.code, "protocol_version_unsupported");
  assert.ok(frame.message.includes(`node ${fixture.subject.nodeId} build=${edgeBuild}`), frame.message);
  assert.ok(frame.message.includes(`center build=${daemonBuildStamp().commit ?? "unknown"}`), frame.message);
  assert.match(frame.message, /ha edge upgrade on the edge node/u);
  assert.deepEqual(reviewDispatchDiagnostic(frame), { code: frame.code, message: frame.message });
});
test("version metadata stays outside the closed dispatch read result", async (t) => {
  const fixture = await fleetFixture(t);
  t.after(() => fixture.close());
  const center = await fixture.center(),
    peer = await rawPeer(fixture.track, center.port, fixture.cert, fixture.subject.nodeId, "machine-secret", {
      buildCommit: "0".repeat(40),
    }),
    response = await peer.request({
      schema: "fleet.operational.read/v1",
      messageId: "dispatch-read-mismatch",
      repoId: fixture.subject.repoId,
      method: "repo.task.dispatches",
      payload: { taskId: fixture.subject.taskId },
    });
  assert.equal(response.schema, "fleet.operational.read.result/v1");
  if (response.schema !== "fleet.operational.read.result/v1") return;
  assert.match(response.versionWarning ?? "", /build differs/u);
  assert.doesNotThrow(() => parseDaemonReadResult("repo.task.dispatches", response.result));
  assert.equal(Object.hasOwn(response.result, "versionWarning"), false);
});
test("previous Fleet edges retain closed dispatch rows; current edges join bounded central lifecycle batches", async (t) => {
  const fixture = await fleetFixture(t, [], "standard", false);
  t.after(() => fixture.close());
  const entries = Array.from({ length: 101 }, (_, index) => ({
      dispatchId: `dispatch-${index}`,
      runtimeSessionId: `runtime-${index}`,
      process: "alive" as const,
    })),
    read = lifecycleReadFor(entries),
    batchSizes: number[] = [];
  let pending = false;
  Object.defineProperty(fixture.host, "read", {
    value: async () => ({
      ok: true,
      status: "ready",
      dispatches: entries.map((entry) => ({
        dispatchId: entry.dispatchId,
        status: "unknown",
        lifecycle: { status: "ready" },
      })),
    }),
  });
  Object.defineProperty(fixture.host, "readDispatchLifecycle", {
    value: async (_repo: string, query: import("@harness-anything/kernel").DispatchLifecycleQuery) => {
      assert.equal(query.by, "dispatch");
      if (query.by !== "dispatch") throw new Error("point batch expected");
      batchSizes.push(query.dispatchIds.length);
      return pending ? { status: "pending", watermark: 1, sourceRevision: 2 } : read(query);
    },
  });
  const center = await fixture.center(),
    peer = await rawPeer(fixture.track, center.port, fixture.cert, fixture.subject.nodeId, "machine-secret"),
    previous = await peer.request({
      schema: "fleet.operational.read/v1",
      messageId: "previous-dispatches",
      repoId: fixture.subject.repoId,
      method: "repo.task.dispatches",
      payload: { taskId: fixture.subject.taskId },
    });
  assert.equal(previous.schema, "fleet.operational.read.result/v1");
  if (previous.schema !== "fleet.operational.read.result/v1") throw new Error("dispatch result expected");
  for (const row of previous.result.dispatches as Record<string, unknown>[]) {
    assert.deepEqual(Object.keys(row).sort(), ["dispatchId", "status"]);
  }
  assert.deepEqual(batchSizes, [], "previous edges do not issue lifecycle queries");
  for (const expected of ["ready", "pending"]) {
    pending = expected === "pending";
    batchSizes.length = 0;
    const current = await readFleetOperationalClient({
      port: center.port,
      ca: fixture.cert,
      servername: "localhost",
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
      repoId: fixture.subject.repoId,
      method: "repo.task.dispatches",
      payload: { taskId: fixture.subject.taskId },
    });
    assert.equal(current.status, expected);
    assert.deepEqual(batchSizes, [100, 1]);
    assert.equal((current.dispatches as Record<string, unknown>[]).length, 101);
    for (const row of current.dispatches as {
      status: string;
      lifecycle: { status: string; policy: { canSteer: boolean } | null };
    }[]) {
      assert.equal(row.lifecycle.status, expected);
      assert.equal(row.status, pending ? "unknown" : "running");
      assert.equal(row.lifecycle.policy?.canSteer ?? false, !pending);
    }
  }
});
test("malformed transfer on a real TLS peer closes only that session", async (t) => {
  const fixture = await fleetFixture(t),
    sockets: import("node:tls").TLSSocket[] = [],
    socketsByNode = new Map<string, import("node:tls").TLSSocket>();
  const server = createServer({ key: fixture.key, cert: fixture.cert }, (socket) => {
    sockets.push(socket);
    let pending = "";
    socket.on("data", (chunk) => {
      pending += chunk.toString("utf8");
      for (;;) {
        const end = pending.indexOf("\n");
        if (end < 0) break;
        const frame = parseFleetFrame(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (frame.schema === "fleet.session.hello/v1") {
          socketsByNode.set(frame.nodeId, socket);
          socket.write(
            serializeFleetFrame({
              schema: "fleet.session.ready/v1",
              messageId: `ready_${frame.messageId}`,
              inReplyTo: frame.messageId,
              sessionId: `session_${frame.nodeId}`,
              maxFrameBytes: 98_304,
              chunkBytes: 64 * 1024,
              centerBuildCommit: daemonBuildStamp().commit,
            }),
          );
          if (frame.nodeId === "edge-stall") socket.pause();
        } else if (frame.schema === "fleet.operational.read/v1")
          socket.write(
            serializeFleetFrame({
              schema: "fleet.operational.read.result/v1",
              messageId: `result_${frame.messageId}`,
              inReplyTo: frame.messageId,
              result: { ok: true },
            }),
          );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await fixture.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const options = {
    port: address.port,
    ca: fixture.cert,
    servername: "localhost",
    credential: "test-credential",
    nodeId: "edge-test",
    timeoutMs: 2_000,
  };
  const [corruptPeer, healthyPeer, stalledPeer, eofPeer] = await Promise.all([
    openPeer({ ...options, nodeId: "edge-corrupt" }),
    openPeer({ ...options, nodeId: "edge-healthy" }),
    openPeer({ ...options, nodeId: "edge-stall" }),
    openPeer({ ...options, nodeId: "edge-eof" }),
  ]);
  const corrupted = socketsByNode.get("edge-corrupt")!;
  corrupted.write(
    serializeFleetFrame({
      schema: "fleet.transfer.begin/v1",
      messageId: "corrupt-transfer",
      correlationId: "request-corrupt",
      direction: "response",
      repoId: "repo",
      totalBytes: 98_305,
      sha256: "a".repeat(64),
    }),
  );
  corrupted.write(
    serializeFleetFrame({
      schema: "fleet.transfer.chunk/v1",
      messageId: "corrupt-transfer_1",
      transferId: "corrupt-transfer",
      sequence: 1,
      offset: 0,
      dataBase64: Buffer.from("x").toString("base64"),
    }),
  );
  await assert.rejects(corruptPeer.next(2_000), /sequence or offset/u);
  const healthy = await healthyPeer.request({
    schema: "fleet.operational.read/v1",
    messageId: healthyPeer.messageId(),
    repoId: "repo",
    method: "repo.task.dispatches",
    payload: {},
  });
  assert.equal(healthy.schema, "fleet.operational.read.result/v1");
  await assert.rejects(
    stalledPeer.request(
      {
        schema: "fleet.operational.read/v1",
        messageId: stalledPeer.messageId(),
        repoId: "repo",
        method: "repo.task.dispatches",
        payload: { value: "x".repeat(8 * 1024 * 1024) },
      },
      100,
    ),
    /Fleet response timeout/u,
  );
  const eofSocket = socketsByNode.get("edge-eof")!;
  eofSocket.write('{"schema":"fleet.transfer.chunk/v1"');
  eofSocket.end();
  await assert.rejects(eofPeer.next(2_000), /Fleet stream ended mid-frame/u);
  corruptPeer.close();
  healthyPeer.close();
  stalledPeer.close();
  eofPeer.close();
});
const tlsSessionTimeoutMs = process.platform === "win32" ? 90_000 : 30_000;
const tlsSessionRecoveryTimeoutMs = process.platform === "win32" ? 180_000 : 60_000;

test(
  "fact record from the real CLI parser crosses TLS and reaches the canonical ledger",
  { timeout: tlsSessionTimeoutMs },
  async (t) => {
    const fixture = await fleetFixture(t);
    t.after(() => fixture.close());
    const center = await fixture.center(),
      { nodeId, repoId, taskId } = fixture.subject,
      peer = await rawPeer(fixture.track, center.port, fixture.cert, nodeId, "machine-secret"),
      metadata = await peer.request({ schema: "fleet.repo.metadata.get/v1", messageId: "fact-metadata", repoId }),
      statement = "The center records the complete edge observation. ".repeat(20),
      parsed = parseThinCommand([
        "fact",
        "record",
        "--task",
        taskId,
        "--statement",
        statement,
        "--source",
        "test:fleet-fact-cli",
        "--confidence",
        "high",
      ]);
    assert.equal(metadata.schema, "fleet.repo.metadata.result/v1");
    assert.equal(parsed.ok, true);
    if (metadata.schema !== "fleet.repo.metadata.result/v1" || !parsed.ok) return;
    const result = await peer.request({
      schema: "fleet.task.command/v1",
      messageId: "record-fact",
      writerEpoch: metadata.writerEpoch,
      opId: "record-fact",
      repoId,
      taskId,
      action: parsed.command.action,
      docChanges: null,
      mirrorBaseCut: null,
    });
    assert.equal(result.schema, "fleet.task.result/v1");
    if (result.schema !== "fleet.task.result/v1") return;
    assert.equal(result.outcome, "applied", JSON.stringify(result));
    assert.equal(result.receipt?.status, "accepted_durable");
    const shown = await fixture.host.run(repoId, { kind: "fact-show", factId: result.receipt?.factId }, fixture.auth);
    assert.equal(shown.outcome, "applied", JSON.stringify(shown));
    assert.ok(String(shown.evidence).includes(statement), String(shown.evidence));
    assert.ok(String(shown.evidence).includes("test:fleet-fact-cli"), String(shown.evidence));
  },
);

async function runFleetRoundTrip(options: RoundTripOptions) {
  const peer = {
    readAccessToken: async () => `device-token-${options.nodeId}`,
    hostname: options.hostname,
    port: options.port,
    ca: options.ca,
    servername: options.servername,
    nodeId: options.nodeId,
    credential: options.credential,
    repoId: options.repoId,
    timeoutMs: options.timeoutMs,
  };
  await catchUpReplica({
    ...peer,
    viewRoot: options.viewRoot,
    diskQuotaBytes: replicaQuota,
  });
  const write = await runFleetWriteClient({ ...options, channel: "replica" });
  const pulled = await catchUpReplica({
    ...peer,
    viewRoot: options.viewRoot,
    diskQuotaBytes: replicaQuota,
  });
  return { ...write, replica: pulled.replica };
}
test(
  "production Fleet TLS writes durable claims, replicates document revisions, and resumes after center restart",
  { timeout: tlsSessionTimeoutMs },
  async (t) => {
    const fixture = await fleetFixture(t);
    t.after(() => fixture.close());
    let center = await fixture.center();
    const firstBody = `# Fleet\n\n${"a".repeat(300 * 1024)}\n`,
      edgeRoot = path.join(fixture.root, "edge");
    const first = await runFleetRoundTrip({
      readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      executionId: fixture.subject.executionId,
      viewRoot: edgeRoot,
      changes: [{ path: fixture.path, body: firstBody }],
    });
    assert.equal(first.center.outcome, "applied");
    assert.equal(first.replica.knownHead.revision, first.center.revision);
    assert.match(first.descriptors[0]!.ref, /^doc-sync-claims\/[0-9a-f]{32}$/u);
    assert.equal("nodeId" in first.descriptors[0]!, false);
    assert.equal("actor" in first.descriptors[0]!, false);
    const currentOne = readReplicaGeneration(
        path.join(edgeRoot, "repos", fixture.subject.repoId, "views", fixture.subject.nodeId),
      ),
      durable = JSON.parse(readFileSync(path.join(fixture.stateRoot, "state.json"), "utf8")) as Record<string, unknown>;
    assert.ok(currentOne);
    assert.equal(currentOne.metadata.position.revision, first.center.revision);
    assert.equal("transfers" in durable, false);
    assert.equal("cursors" in durable, false);
    assert.equal(JSON.stringify(durable).includes(firstBody), false);
    const secondBody = `${firstBody}delta\n`,
      second = await runFleetRoundTrip({
        readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
        port: center.port,
        ca: fixture.cert,
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        repoId: fixture.subject.repoId,
        executionId: fixture.subject.executionId,
        viewRoot: edgeRoot,
        changes: [{ path: fixture.path, body: secondBody, baseBlobSha256: sha256Bytes(Buffer.from(firstBody)) }],
      });
    assert.equal(second.center.outcome, "applied");
    assert.ok(second.replica.knownHead.sequence > first.replica.knownHead.sequence);
    assert.equal(second.replica.knownHead.revision, second.center.revision);
    const view = locateFleetMirrorView(edgeRoot, fixture.subject.repoId)!;
    assert.equal(fleetMirrorCutFile(view, fixture.path)?.toString("utf8"), secondBody);
    await center.close();
    center = await fixture.center();
    const recovered = await catchUpReplica({
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      viewRoot: edgeRoot,
      diskQuotaBytes: replicaQuota,
      readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
    });
    assert.deepEqual(recovered.replica.knownHead, second.replica.knownHead);
    const shown = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "doc-show", path: fixture.path },
      fixture.auth,
    );
    assert.equal(shown.evidence, secondBody);
  },
);
// A settled unregistration cuts the node's live session before the operation returns; whatever
// authenticates afterwards still finds no owner for its frames. Both layers are observable here.
test(
  "a node unregistered while it stays connected is cut, and its next session has no owner",
  { timeout: tlsSessionTimeoutMs },
  async (t) => {
    const fixture = await fleetFixture(t);
    t.after(() => fixture.close());
    const center = await fixture.center(),
      { nodeId, repoId, taskId } = fixture.subject,
      peer = await rawPeer(fixture.track, center.port, fixture.cert, nodeId, "machine-secret"),
      answer = (frame: FleetFrameV1) =>
        frame.schema === "fleet.error/v1"
          ? frame.code
          : frame.schema === "fleet.task.result/v1"
            ? frame.outcome
            : frame.schema,
      assigned = await peer.request({ schema: "fleet.repo.metadata.get/v1", messageId: "subject", repoId });
    assert.equal(assigned.schema, "fleet.repo.metadata.result/v1");
    if (assigned.schema !== "fleet.repo.metadata.result/v1") return;
    const receipt = (messageId: string) =>
        peer.request({ schema: "fleet.receipt.get/v1", messageId, repoId, opId: "op-unknown" }),
      task = (opId: string, action: Record<string, unknown>) =>
        peer.request({
          schema: "fleet.task.command/v1",
          messageId: opId,
          writerEpoch: assigned.writerEpoch,
          opId,
          repoId,
          taskId,
          action: { ...action, taskId },
          docChanges: null,
          mirrorBaseCut: null,
        } as FleetFrameV1),
      progress = (opId: string) => task(opId, { kind: "task-progress-append", text: opId });
    // While the node is registered the same three frames are answered.
    assert.equal(answer(await receipt("receipt-while-registered")), "fleet.receipt.result/v1");
    await assert.rejects(task("show-while-registered", { kind: "task-show" }), /closed schema/u);
    assert.equal(answer(await progress("progress-while-registered")), "applied");
    const before = fixture.eventCount();

    signInAt(fixture.userRoot, "person-owner");
    const admin = fixture.admin(center),
      listed = (await admin.run({ operation: "node-list" })).nodes as { nodeId: string; version: string }[],
      removed = await admin.run({
        operation: "node-unregister",
        confirm: true,
        force: true,
        operationId: "unregister-connected-node",
        nodeId,
        expectedVersion: listed.find((node) => node.nodeId === nodeId)!.version,
      });
    assert.equal(removed.ok, true, JSON.stringify(removed));

    // The settled removal cut the existing session: no frame on it is processed or answered any more.
    await peer.closed;
    assert.equal(fixture.eventCount(), before, "nothing was written for the unregistered node");
    await assert.rejects(
      rawPeer(fixture.track, center.port, fixture.cert, nodeId, "machine-secret"),
      /authentication_failed/u,
    );
  },
);

test("center rejects the retired full-entry/Git-cut durable transfer shape", async (t) => {
  const fixture = await fleetFixture(t);
  t.after(() => fixture.close());
  mkdirSync(fixture.stateRoot, { recursive: true });
  writeFileSync(
    path.join(fixture.stateRoot, "state.json"),
    JSON.stringify({
      uploads: {},
      cursors: {},
      transfers: {
        legacy: {
          entries: [{ path: fixture.path, body: "retired" }],
          cut: { revision: 1, commitSha: "a".repeat(40), headDigest: `sha256:${"b".repeat(64)}` },
        },
      },
    }),
  );
  await assert.rejects(fixture.center(), /retired delivery state/u);
});
test(
  "split UTF-8 frame preserves multibyte text in both TLS directions",
  { timeout: tlsSessionTimeoutMs },
  async (t) => {
    const fixture = await fleetFixture(t);
    t.after(() => fixture.close());
    const probe = serializeFleetFrame({
        schema: "fleet.upload.begin/v1",
        opId: "op-upload-test",
        messageId: "unicode-probe",
        repoId: fixture.subject.repoId,
        content: { sha256: sha256Bytes(Buffer.from("unicode")), size: 7, mediaType: "text/雪" },
      }),
      probeBytes = Buffer.from(probe),
      split = probeBytes.indexOf(Buffer.from("雪")) + 1;
    for (const direction of ["center", "edge"]) {
      const decoder = new FleetUtf8LineDecoder();
      assert.deepEqual(
        [...decoder.push(probeBytes.subarray(0, split)), ...decoder.push(probeBytes.subarray(split))],
        [probe.slice(0, -1)],
        direction,
      );
    }
    const center = await fixture.center();
    const peer = await rawPeer(fixture.track, center.port, fixture.cert, fixture.subject.nodeId, "machine-secret"),
      inbound = await peer.split(
        {
          schema: "fleet.upload.begin/v1",
          opId: "op-upload-test",
          messageId: "unicode-in",
          repoId: fixture.subject.repoId,
          content: { sha256: sha256Bytes(Buffer.from("unicode")), size: 7, mediaType: "text/雪" },
        },
        "雪",
      );
    assert.equal(inbound.schema, "fleet.upload.ready/v1");
    peer.close();
    await center.close();
    let sawUpload = false,
      buffer = "";
    const scripted = createServer({ key: fixture.key, cert: fixture.cert }, (socket) => {
      fixture.track(() => socket.destroy());
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        for (;;) {
          const end = buffer.indexOf("\n");
          if (end < 0) break;
          const frame = parseFleetFrame(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          if (frame.schema === "fleet.session.hello/v1")
            splitWrite(
              socket,
              {
                schema: "fleet.session.ready/v1",
                messageId: "split_session",
                inReplyTo: frame.messageId,
                sessionId: "split-session",
                maxFrameBytes: 96 * 1024,
                chunkBytes: 64 * 1024,
                loginAuthority: { url: "https://example.invalid", realm: "雪", clientId: "test" },
              },
              "雪",
            );
          else if (frame.schema === "fleet.repo.metadata.get/v1")
            socket.write(
              serializeFleetFrame({
                schema: "fleet.repo.metadata.result/v1",
                messageId: "split_metadata",
                inReplyTo: frame.messageId,
                personId: "person-owner",
                actionAllowed: null,
                repoId: fixture.subject.repoId,
                baseLedgerSha: { repoId: fixture.subject.repoId, revision: 0, headDigest: `sha256:${"0".repeat(64)}` },
                writerEpoch: 1,
                replicationSequence: 0,
                originUrl: null,
                originPushUrls: [],
                defaultBranch: null,
                defaultBranchCommit: null,
              }),
            );
          else if (frame.schema === "fleet.upload.begin/v1") {
            sawUpload = true;
            socket.write(
              serializeFleetFrame({
                schema: "fleet.error/v1",
                messageId: "split_stop",
                inReplyTo: frame.messageId,
                code: "probe_complete",
                message: "Probe complete.",
                retryable: false,
                resumeOffset: null,
              }),
            );
          }
        }
      });
    });
    fixture.track(() => scripted.close());
    await new Promise<void>((resolve, reject) => {
      scripted.once("error", reject);
      scripted.listen(0, "127.0.0.1", () => resolve());
    });
    const address = scripted.address();
    if (!address || typeof address === "string") throw new Error("scripted TLS server did not bind");
    await assert.rejects(
      runFleetWriteClient({
        readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
        port: address.port,
        ca: fixture.cert,
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        repoId: fixture.subject.repoId,
        executionId: fixture.subject.executionId,
        channel: "replica",
        changes: [{ path: fixture.path, body: "unicode" }],
      }),
      (error: unknown) => {
        assert.equal((error as { readonly code?: string }).code, "probe_complete");
        return true;
      },
    );
    assert.equal(sawUpload, true);
  },
);
test(
  "failed Fleet hello closes the socket before session ownership transfers",
  { timeout: tlsSessionTimeoutMs },
  async (t) => {
    const fixture = await fleetFixture(t);
    for (const mode of ["timeout", "remote-error", "unexpected-frame"] as const) {
      const closed = Promise.withResolvers<void>(),
        helloObserved = Promise.withResolvers<void>(),
        server = createServer({ key: fixture.key, cert: fixture.cert }, (socket) => {
          fixture.track(() => socket.destroy());
          socket.once("close", closed.resolve);
          const decoder = new FleetUtf8LineDecoder();
          socket.on("data", (chunk) => {
            for (const line of decoder.push(chunk)) {
              const hello = parseFleetFrame(line);
              assert.equal(hello.schema, "fleet.session.hello/v1");
              helloObserved.resolve();
              // Withhold a response entirely to exercise the handshake timeout without a sleep.
              if (mode === "timeout") continue;
              socket.write(
                serializeFleetFrame(
                  mode === "remote-error"
                    ? {
                        schema: "fleet.error/v1",
                        messageId: "hello-rejected",
                        inReplyTo: hello.messageId,
                        code: "hello_rejected",
                        message: "Session hello rejected.",
                        retryable: false,
                        resumeOffset: null,
                      }
                    : hello,
                ),
              );
            }
          });
        });
      fixture.track(() => server.close());
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("hello test server did not bind");
      const failedHello = assert.rejects(
        readFleetRepositoryMetadataClient({
          readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
          port: address.port,
          ca: fixture.cert,
          nodeId: fixture.subject.nodeId,
          credential: "machine-secret",
          repoId: fixture.subject.repoId,
          timeoutMs: mode === "timeout" ? 1_000 : 5_000,
        }),
        mode === "timeout"
          ? /Fleet response timeout/u
          : mode === "remote-error"
            ? /hello_rejected/u
            : /session ready expected/u,
      );
      await Promise.all([helloObserved.promise, failedHello]);
      // A rejected open must release its own socket; the fixture has not reclaimed it yet.
      await closed.promise;
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  },
);
test(
  "Fleet RPC and replication rotate from a refused primary to a secondary TLS endpoint",
  { timeout: 60_000 },
  async (t) => {
    const fixture = await fleetFixture(t);
    t.after(() => fixture.close());
    const center = await fixture.center(),
      reservation = createNetServer();
    await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
    const primaryPort = (reservation.address() as { readonly port: number }).port;
    await new Promise<void>((resolve, reject) => reservation.close((error) => (error ? reject(error) : resolve())));
    const endpoints = [
      { host: "127.0.0.1", port: primaryPort, priority: 0 },
      { host: "127.0.0.1", port: center.port, servername: "localhost", priority: 1 },
    ];
    const opId = randomUUID(),
      before = fixture.eventCount(),
      command = () =>
        runFleetEdgeRetry({
          timeoutMs: 20_000,
          write: () =>
            runFleetTaskCommandClient({
              endpoints,
              endpointSelector: selector,
              port: primaryPort,
              ca: fixture.cert,
              servername: "localhost",
              nodeId: fixture.subject.nodeId,
              credential: "machine-secret",
              readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
              repoId: fixture.subject.repoId,
              taskId: null,
              opId,
              action: {
                kind: "fact-record",
                statement: "A refused primary endpoint selected the TLS fallback.",
                evidenceSource: "test:fleet-endpoint-failover",
                confidence: "high",
                memoryClass: "semantic",
                memoryTags: [],
              } as never,
              waitMs: 5_000,
              timeoutMs: 10_000,
            }),
        });
    const selector = new FleetEndpointSelector(endpoints),
      receipt = await command();
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.equal(receipt.opId, opId);
    assert.equal(fixture.eventCount(), before + 1);
    const replicaRoot = path.join(fixture.root, "failover-replica"),
      replicaOptions = {
        hostname: "127.0.0.1",
        port: primaryPort,
        endpoints,
        endpointSelector: new FleetEndpointSelector(endpoints),
        ca: fixture.cert,
        servername: "localhost",
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
        repoId: fixture.subject.repoId,
        viewRoot: replicaRoot,
        diskQuotaBytes: replicaQuota,
      },
      centerMetadata = await readFleetRepositoryMetadataClient({
        hostname: "127.0.0.1",
        port: center.port,
        ca: fixture.cert,
        servername: "localhost",
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
        repoId: fixture.subject.repoId,
      }),
      controller = new AbortController(),
      replicaSync = runFleetReplicaSync({ ...replicaOptions, signal: controller.signal });
    try {
      await waitForFleetReplicaSequence(replicaOptions, centerMetadata.replicationSequence, controller.signal);
      const generation = readReplicaGeneration(
        path.join(replicaRoot, "repos", fixture.subject.repoId, "views", fixture.subject.nodeId),
      );
      assert.equal(generation?.metadata.position.sequence, centerMetadata.replicationSequence);
    } finally {
      controller.abort();
      await replicaSync;
    }
  },
);

test("Fleet connection timeout remains distinct from response timeout", async () => {
  const sockets: Socket[] = [],
    server = createNetServer((socket) => sockets.push(socket));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await assert.rejects(
      openPeer({
        port: address.port,
        ca: "unused until TLS completes",
        nodeId: "edge-connection-timeout",
        credential: "test-credential",
        timeoutMs: 1_000,
      }),
      /Fleet connection timeout/u,
    );
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});
test(
  "production Fleet session rejects provenance, revocation, owner removal, content mismatch, and ninth active upload before L1",
  { timeout: tlsSessionTimeoutMs },
  async (t) => {
    const fixture = await fleetFixture(t);
    t.after(() => fixture.close());
    const conflictingContent = { sha256: "d".repeat(64), size: 1, mediaType: "text/plain" },
      conflictingUploadId = digestId(
        fixture.subject.nodeId,
        fixture.subject.repoId,
        "op-upload-test",
        conflictingContent.sha256,
        String(conflictingContent.size),
        conflictingContent.mediaType,
      );
    mkdirSync(fixture.stateRoot, { recursive: true });
    writeFileSync(
      path.join(fixture.stateRoot, "state.json"),
      JSON.stringify({
        uploads: {
          "foreign-upload": {
            nodeId: "node-two",
            repoId: fixture.subject.repoId,
            content: { sha256: "e".repeat(64), size: 1, mediaType: "text/plain" },
            descriptor: null,
          },
          [conflictingUploadId]: {
            nodeId: fixture.subject.nodeId,
            repoId: fixture.subject.repoId,
            content: { ...conflictingContent, size: 2 },
            descriptor: null,
          },
        },
      }),
    );
    const center = await fixture.center(1),
      before = fixture.eventCount();
    console.log("tls-session-checkpoint: center");
    await assert.rejects(
      rawPeer(fixture.track, center.port, fixture.cert, fixture.subject.nodeId, "wrong-machine-secret"),
      /authentication_failed/u,
    );
    let peer = await rawPeer(fixture.track, center.port, fixture.cert, fixture.subject.nodeId, "machine-secret");
    console.log("tls-session-checkpoint: authenticated-peer");
    const replayedHello = await peer.request({
      schema: "fleet.session.hello/v1",
      messageId: "replayed-hello",
      protocolVersion: { major: 1, minor: 0 },
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
    });
    assert.equal(replayedHello.schema, "fleet.error/v1");
    if (replayedHello.schema === "fleet.error/v1") assert.equal(replayedHello.code, "hello_replayed");
    console.log("tls-session-checkpoint: replayed-hello");
    const staging = path.join(fixture.repo, ".harness", "fleet-uploads"),
      stagingTarget = path.join(fixture.root, "unsafe-staging-target");
    mkdirSync(stagingTarget);
    symlinkSync(stagingTarget, staging, process.platform === "win32" ? "junction" : undefined);
    const unsafeStaging = await peer.request({
      schema: "fleet.upload.begin/v1",
      opId: "op-upload-test",
      messageId: "unsafe-staging",
      repoId: fixture.subject.repoId,
      content: { sha256: "c".repeat(64), size: 1, mediaType: "text/plain" },
    });
    assert.equal(unsafeStaging.schema, "fleet.error/v1");
    if (unsafeStaging.schema === "fleet.error/v1") assert.equal(unsafeStaging.code, "unsafe_staging");
    if (process.platform === "win32") rmdirSync(staging);
    else rmSync(staging);
    const uploadConflict = await peer.request({
      schema: "fleet.upload.begin/v1",
      opId: "op-upload-test",
      messageId: "upload-conflict",
      repoId: fixture.subject.repoId,
      content: conflictingContent,
    });
    assert.equal(uploadConflict.schema, "fleet.error/v1");
    if (uploadConflict.schema === "fleet.error/v1") assert.equal(uploadConflict.code, "upload_conflict");
    console.log("tls-session-checkpoint: upload-conflict");
    const ownerLookup = fixture.blockOwnerLookup(),
      timedOutRoundTrip = assert.rejects(
        runFleetRoundTrip({
          readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
          port: center.port,
          ca: fixture.cert,
          nodeId: fixture.subject.nodeId,
          credential: "machine-secret",
          repoId: fixture.subject.repoId,
          executionId: fixture.subject.executionId,
          viewRoot: path.join(fixture.root, "timeout-edge"),
          changes: [{ path: fixture.path, body: "timeout" }],
          timeoutMs: 1_000,
        }),
        /Fleet response timeout/u,
      );
    try {
      await Promise.all([ownerLookup.entered, timedOutRoundTrip]);
    } finally {
      ownerLookup.release();
    }
    console.log("tls-session-checkpoint: delayed-client-timeout");
    const spoofed = await peer.raw({
      schema: "fleet.upload.begin/v1",
      opId: "op-upload-test",
      messageId: "spoof",
      repoId: fixture.subject.repoId,
      content: { sha256: "a".repeat(64), size: 1, mediaType: "text/plain", actor: { personId: "forged" } },
    });
    assert.equal(spoofed.schema, "fleet.error/v1");
    if (spoofed.schema === "fleet.error/v1") assert.equal(spoofed.code, "invalid_frame");
    console.log("tls-session-checkpoint: spoofed");
    assert.equal(fixture.transportErrors.length, 0, "a malformed frame is the edge's fault, not a handler failure");
    // A handler that crashes on something other than the frame is reported as such and logged.
    fixture.failOwnerLookup(new Error("registry unreadable"));
    const crashed = await peer.request({
      schema: "fleet.upload.begin/v1",
      opId: "op-upload-test",
      messageId: "handler-crash",
      repoId: fixture.subject.repoId,
      content: { sha256: sha256Bytes(Buffer.from("crash")), size: 5, mediaType: "text/plain" },
    });
    fixture.failOwnerLookup(null);
    assert.equal(crashed.schema, "fleet.error/v1");
    if (crashed.schema === "fleet.error/v1") assert.equal(crashed.code, "handler_failed");
    assert.equal(fixture.transportErrors.length, 1);
    console.log("tls-session-checkpoint: handler-crash");
    assert.match(String((fixture.transportErrors[0] as { error: unknown }).error), /registry unreadable/u);
    const unknownUpload = await peer.request({
      schema: "fleet.upload.chunk/v1",
      opId: "op-upload-test",
      messageId: "unknown-upload",
      uploadId: "foreign-upload",
      offset: 0,
      dataBase64: Buffer.from("x").toString("base64"),
    });
    assert.equal(unknownUpload.schema, "fleet.error/v1");
    if (unknownUpload.schema === "fleet.error/v1") assert.equal(unknownUpload.code, "upload_unknown");
    console.log("tls-session-checkpoint: unknown-upload");
    for (let index = 0; index < 9; index += 1) {
      const response = await peer.request({
        schema: "fleet.upload.begin/v1",
        opId: "op-upload-test",
        messageId: `busy-${index}`,
        repoId: fixture.subject.repoId,
        content: { sha256: sha256Bytes(Buffer.from(`partial-${index}`)), size: 9, mediaType: "text/plain" },
      });
      if (index < 8) assert.equal(response.schema, "fleet.upload.ready/v1");
      else {
        assert.equal(response.schema, "fleet.error/v1");
        if (response.schema === "fleet.error/v1") {
          assert.equal(response.code, "busy");
          assert.equal(response.retryable, true);
        }
      }
    }
    console.log("tls-session-checkpoint: ninth-upload");
    peer.close();
    peer = await rawPeer(fixture.track, center.port, fixture.cert, fixture.subject.nodeId, "machine-secret");
    console.log("tls-session-checkpoint: second-peer");
    const declared = Buffer.from("abc"),
      ready = await peer.request({
        schema: "fleet.upload.begin/v1",
        opId: "op-upload-test",
        messageId: "bad-begin",
        repoId: fixture.subject.repoId,
        content: { sha256: sha256Bytes(declared), size: declared.byteLength, mediaType: "text/plain" },
      });
    assert.equal(ready.schema, "fleet.upload.ready/v1");
    if (ready.schema !== "fleet.upload.ready/v1") throw new Error("ready expected");
    const gap = await peer.request({
      schema: "fleet.upload.chunk/v1",
      opId: "op-upload-test",
      messageId: "gap-chunk",
      uploadId: ready.uploadId,
      offset: ready.resumeOffset + 1,
      dataBase64: Buffer.from("x").toString("base64"),
    });
    assert.equal(gap.schema, "fleet.error/v1");
    if (gap.schema === "fleet.error/v1") {
      assert.equal(gap.code, "upload_gap");
      assert.equal(gap.resumeOffset, ready.resumeOffset);
    }
    await peer.request({
      schema: "fleet.upload.chunk/v1",
      opId: "op-upload-test",
      messageId: "bad-chunk",
      uploadId: ready.uploadId,
      offset: ready.resumeOffset,
      dataBase64: Buffer.from("xyz").toString("base64"),
    });
    // Replay comparison reads only the window a retried chunk names: identical
    // bytes at a non-zero offset are accepted, divergent bytes are refused.
    const replayed = await peer.request({
      schema: "fleet.upload.chunk/v1",
      opId: "op-upload-test",
      messageId: "replay-chunk",
      uploadId: ready.uploadId,
      offset: 1,
      dataBase64: Buffer.from("yz").toString("base64"),
    });
    assert.equal(replayed.schema, "fleet.upload.ready/v1");
    const divergent = await peer.request({
      schema: "fleet.upload.chunk/v1",
      opId: "op-upload-test",
      messageId: "divergent-chunk",
      uploadId: ready.uploadId,
      offset: 1,
      dataBase64: Buffer.from("zz").toString("base64"),
    });
    assert.equal(divergent.schema, "fleet.error/v1");
    if (divergent.schema === "fleet.error/v1") assert.equal(divergent.code, "upload_replay_mismatch");
    const bad = await peer.request({
      schema: "fleet.upload.finish/v1",
      opId: "op-upload-test",
      messageId: "bad-finish",
      uploadId: ready.uploadId,
    });
    assert.equal(bad.schema, "fleet.error/v1");
    if (bad.schema === "fleet.error/v1") assert.equal(bad.code, "content_claim_mismatch");
    peer.close();
    fixture.owners.keycloak.nodeClients.delete(`harness-node-${fixture.subject.nodeId}`);
    peer = await rawPeer(fixture.track, center.port, fixture.cert, fixture.subject.nodeId, "machine-secret");
    const expired = await peer.request({
      schema: "fleet.repo.metadata.get/v1",
      messageId: "expired",
      repoId: fixture.subject.repoId,
    });
    assert.equal(expired.schema, "fleet.error/v1");
    if (expired.schema === "fleet.error/v1") assert.equal(expired.code, "node_owner_unregistered");
    peer.close();
    assert.equal(fixture.eventCount(), before);
  },
);
test(
  "disconnect and crash recovery preserve upload and document idempotency while a lagging replica never holds the repo mutex",
  { timeout: tlsSessionRecoveryTimeoutMs },
  async (t) => {
    const fixture = await fleetFixture(t),
      edgeRoot = path.join(fixture.root, "fault-edge"),
      bodyFile = path.join(fixture.root, "fault-body"),
      markerFile = path.join(fixture.root, "fault-marker");
    t.after(() => fixture.close());
    let center = await fixture.center();
    const firstBody = `# Recovery\n\n${"r".repeat(300 * 1024)}\n`;
    writeFileSync(bodyFile, firstBody);
    let base = {
      port: center.port,
      caFile: fixture.certFile,
      servername: "localhost",
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      executionId: fixture.subject.executionId,
      viewRoot: edgeRoot,
      path: fixture.path,
      bodyFile,
      markerFile,
      label: "fault",
    };
    const initial = fixture.eventCount();
    assert.equal((await runFaultChild(fixture, { ...base, killAfterPartialUpload: true })).code, 74);
    assert.equal(fixture.eventCount(), initial);
    assert.ok(Number(readFileSync(markerFile, "utf8")) > 0);
    rmSync(markerFile, { force: true });
    await center.close();
    center = await fixture.center();
    base = { ...base, port: center.port };
    assert.equal((await runFaultChild(fixture, { ...base, killOnSchema: "fleet.upload.result/v1" })).code, 73);
    assert.equal(fixture.eventCount(), initial);
    rmSync(markerFile, { force: true });
    const first = await runFaultChild(fixture, base);
    assert.equal(first.code, 0);
    await waitForEventCount(fixture, initial + 1);
    const firstCut = center.status().replicas.find((row) => row.viewId === fixture.subject.viewId)?.ackRevision,
      secondBody = `${firstBody}second\n`,
      secondBase = await ledgerBase(fixture);
    writeFileSync(bodyFile, secondBody);
    const beforeSecond = fixture.eventCount();
    assert.equal(
      (
        await runFaultChild(fixture, {
          ...base,
          baseLedgerSha: secondBase.ledger,
          baseBlobSha256: sha256Bytes(Buffer.from(firstBody)),
          killOnSchema: "fleet.doc.result/v1",
        })
      ).code,
      73,
    );
    await waitForEventCount(fixture, beforeSecond + 1);
    assert.equal(center.status().replicas.find((row) => row.viewId === fixture.subject.viewId)?.ackRevision, firstCut);
    const status = fixture.host.run(
      fixture.subject.repoId,
      { kind: "doc-status", paths: [fixture.path] },
      fixture.auth,
    );
    const probe = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "task-create", taskId: "task-hol-probe", title: "HOL probe" },
      fixture.auth,
    );
    assert.equal(probe.outcome, "applied");
    await waitForReceiptCommit(fixture.host, fixture.subject.repoId, probe.opId, fixture.auth);
    assert.equal((await status).outcome, "applied");
    assert.equal(center.status().replicas.find((row) => row.viewId === fixture.subject.viewId)?.ackRevision, firstCut);
    const afterProbe = fixture.eventCount();
    assert.equal(
      (
        await runFaultChild(fixture, {
          ...base,
          baseLedgerSha: secondBase.ledger,
          baseBlobSha256: sha256Bytes(Buffer.from(firstBody)),
        })
      ).code,
      0,
    );
    assert.equal(fixture.eventCount(), afterProbe);
  },
);
async function waitForEventCount(fixture: Awaited<ReturnType<typeof fleetFixture>>, expected: number): Promise<void> {
  await waitForDurableValue(() => (fixture.eventCount() === expected ? true : null));
  assert.equal(fixture.eventCount(), expected, "SQLite ledger did not reach the expected bounded cut");
}
async function ledgerBase(fixture: Awaited<ReturnType<typeof fleetFixture>>): Promise<{ ledger: LedgerCutIdentity }> {
  const status = await fixture.host.run(
    fixture.subject.repoId,
    { kind: "doc-status", paths: [fixture.path] },
    fixture.auth,
  );
  if (status.detail?.kind !== "doc_sync") throw new Error("doc status lacks ledger cut");
  return { ledger: status.detail.currentLedgerSha };
}
function runFaultChild(
  fixture: Awaited<ReturnType<typeof fleetFixture>>,
  config: Record<string, unknown>,
): Promise<{ code: number; output: string }> {
  const configFile = path.join(fixture.root, `fault-${Date.now()}-${Math.random()}.json`);
  writeFileSync(configFile, JSON.stringify(config));
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [path.join(import.meta.dirname, "fixtures/fleet-edge-child.mjs"), configFile],
      { env: { ...process.env, PATH: fixture.emptyPath }, stdio: ["ignore", "pipe", "pipe"] },
    );
    fixture.track(() => child.kill("SIGKILL"));
    let output = "",
      errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      errors += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === null || ![0, 73, 74, 75].includes(code)) reject(new Error(`fault edge exited ${code}: ${errors}`));
      else resolve({ code, output });
    });
  });
}
