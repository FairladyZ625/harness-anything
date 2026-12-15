// harness-test-tier: integration
import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { connect, type TLSSocket } from "node:tls";
import { sha256Bytes } from "@harness-anything/kernel";
import { makeTaskEventStore, makeTaskProjection } from "@harness-anything/storage";
import { projectDispatchLifecycleEvent } from "../../storage/src/projection/dispatch-lifecycle-projection.ts";
import { withTempStoreAsync } from "../../storage/test/store/helpers.ts";
import { initRepo } from "../../storage/test/store/task-event-store.fixtures.ts";
import type { FleetTlsCenter } from "../src/daemon-host/fleet/center.ts";
import { parseFleetFrame, serializeFleetFrame, type FleetFrameV1 } from "../src/daemon-host/fleet/command-protocol.ts";
import { openPeer, readFleetLoginAuthorityClient, runFleetReplicaStream } from "../src/daemon-host/fleet/peer.ts";
import { managedRbacReceiptJournal } from "../src/daemon-host/access-admin-state.ts";
import { KeycloakPolicyAdapter } from "@harness-anything/authorization/keycloak";
import { signInAt } from "./keycloak.fixtures.ts";
import { createNodeRetirement } from "../src/daemon-host/fleet/node-retirement.ts";
import { AccessAdminService } from "../src/daemon-host/access-admin-service.ts";
import { AUTHORITY_CLIENT_ID_FIELD, createIdentitySession } from "../src/daemon-host/authorization-provider.ts";
import { readEdgeRepository, withEdgeReadModel } from "../src/daemon-host/fleet-edge-task-read.ts";
import { readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { parseThinCommand } from "@harness-anything/cli/internal/cli/thin-command";
import { lifecycleEvent } from "./dispatch-lifecycle-read.fixtures.ts";
import { fleetFixture, rawPeer, replicaQuota } from "./fleet-tls-session.fixture.ts";
import { catchUpReplica } from "./replica-catch-up.fixture.ts";
import * as fleetDeclarationLifecycleCases from "./fleet-declaration-lifecycle.cases.ts";
import * as fleetNodeSessionStatusCases from "./fleet-node-session-status.cases.ts";
import * as fleetResumeAdmissionCases from "./fleet-resume-admission.cases.ts";
import * as fleetCenterAdmissionCases from "./fleet-center-admission.cases.ts";

// A settled unregistration is the center cutting the node's live sessions, not a per-frame question.
// These cases cover repository metadata and the upload/ack family, plus a handshake still awaiting
// its verdict and a removal whose receipt only settles through reconcile.
async function unregisterNodeOne(
  fixture: Awaited<ReturnType<typeof fleetFixture>>,
  center: FleetTlsCenter,
  operationId: string,
): Promise<Record<string, unknown>> {
  const admin = fixture.admin(center),
    listed = (await admin.run({ operation: "node-list" })).nodes as { nodeId: string; version: string }[],
    removed = await admin.run({
      operation: "node-unregister",
      confirm: true,
      force: true,
      operationId,
      nodeId: fixture.subject.nodeId,
      expectedVersion: listed.find((node) => node.nodeId === fixture.subject.nodeId)!.version,
    });
  assert.equal(removed.ok, true, JSON.stringify(removed));
  return removed;
}

test(
  "unregistering a node cuts its connected session while another node's frames keep being answered",
  { timeout: 30_000 },
  async (t) => {
    const fixture = await fleetFixture(t);
    t.after(() => fixture.close());
    const center = await fixture.center(),
      { nodeId, repoId } = fixture.subject,
      peer = await rawPeer(fixture.track, center.port, fixture.cert, nodeId, "machine-secret"),
      other = await rawPeer(fixture.track, center.port, fixture.cert, fixture.peerSubject.nodeId, "machine-secret"),
      assigned = await peer.request({ schema: "fleet.repo.metadata.get/v1", messageId: "metadata", repoId }),
      body = "a retired machine staged this before its removal",
      answer = (frame: FleetFrameV1) =>
        frame.schema === "fleet.error/v1"
          ? frame.code
          : frame.schema === "fleet.ack.result/v1"
            ? frame.outcome
            : frame.schema;
    assert.equal(assigned.schema, "fleet.repo.metadata.result/v1");
    if (assigned.schema !== "fleet.repo.metadata.result/v1") return;
    assert.equal(
      answer(
        await other.request({
          schema: "fleet.repo.metadata.get/v1",
          messageId: "other-metadata",
          repoId: fixture.peerSubject.repoId,
        }),
      ),
      "fleet.repo.metadata.result/v1",
    );
    // While the node is registered, repository metadata and upload/ack frames all work.
    const ready = await peer.request({
      schema: "fleet.upload.begin/v1",
      opId: "op-upload-test",
      messageId: "begin",
      repoId,
      content: {
        sha256: sha256Bytes(Buffer.from(body)),
        size: Buffer.byteLength(body),
        mediaType: "text/plain",
      },
    });
    assert.equal(ready.schema, "fleet.upload.ready/v1");
    if (ready.schema !== "fleet.upload.ready/v1") return;
    const chunked = await peer.request({
      schema: "fleet.upload.chunk/v1",
      opId: "op-upload-test",
      messageId: "chunk",
      uploadId: ready.uploadId,
      offset: 0,
      dataBase64: Buffer.from(body).toString("base64"),
    });
    assert.equal(chunked.schema, "fleet.upload.ready/v1");
    const staged = await peer.request({
      schema: "fleet.upload.finish/v1",
      opId: "op-upload-test",
      messageId: "finish",
      uploadId: ready.uploadId,
    });
    assert.equal(staged.schema, "fleet.upload.result/v1");
    // A live replication transfer is cut by the same removal; that conversation is covered by
    // fleet-replication.integration's revocation case. Here the staged upload proves the session
    // is active and answered before the cut.
    const before = fixture.eventCount();

    fixture.owners.keycloak.accessAdmin();
    signInAt(fixture.userRoot, "person-admin");
    await unregisterNodeOne(fixture, center, "unregister-cut-connected");

    // The settled removal cut the session: frames buffered on it are neither processed nor answered.
    await peer.closed;
    assert.equal(fixture.eventCount(), before, "nothing was written for the unregistered node");
    // The other node's existing session is untouched and keeps answering.
    assert.equal(
      answer(
        await other.request({
          schema: "fleet.repo.metadata.get/v1",
          messageId: "other-after-cut",
          repoId: fixture.peerSubject.repoId,
        }),
      ),
      "fleet.repo.metadata.result/v1",
    );
    other.close();
  },
);

test("an unregistration that lands mid-handshake leaves no live connection behind", { timeout: 30_000 }, async (t) => {
  const fixture = await fleetFixture(t);
  t.after(() => fixture.close());
  const center = await fixture.center(),
    hold = fixture.holdAuthenticate(),
    socket = await new Promise<TLSSocket>((resolve, reject) => {
      const candidate = connect(
        { host: "127.0.0.1", port: center.port, ca: fixture.cert, servername: "localhost" },
        () => resolve(candidate),
      );
      candidate.once("error", reject);
    }),
    frames: FleetFrameV1[] = [];
  fixture.track(() => socket.destroy());
  socket.on("error", () => undefined);
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  socket.on("data", (chunk) => {
    let buffer = chunk.toString("utf8");
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end < 0) break;
      frames.push(parseFleetFrame(buffer.slice(0, end)));
      buffer = buffer.slice(end + 1);
    }
  });
  socket.write(
    serializeFleetFrame({
      schema: "fleet.session.hello/v1",
      messageId: "hello",
      protocolVersion: { major: 1, minor: 0 },
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
    }),
  );
  await hold.started;
  const before = fixture.eventCount();

  fixture.owners.keycloak.accessAdmin();
  signInAt(fixture.userRoot, "person-admin");
  await unregisterNodeOne(fixture, center, "unregister-mid-handshake");
  // The verdict this handshake awaited was read before the removal; it arrives late.
  hold.release(true);

  await closed;
  assert.deepEqual(
    frames.map((frame) => frame.schema),
    [],
    "no session was readied for the removed node",
  );
  assert.equal(fixture.eventCount(), before);
});

test("a removal whose receipt never settled cuts through reconcile", { timeout: 30_000 }, async (t) => {
  const fixture = await fleetFixture(t);
  t.after(() => fixture.close());
  const center = await fixture.center(),
    { nodeId, repoId } = fixture.subject,
    peer = await rawPeer(fixture.track, center.port, fixture.cert, nodeId, "machine-secret"),
    assigned = await peer.request({ schema: "fleet.repo.metadata.get/v1", messageId: "metadata", repoId });
  assert.equal(assigned.schema, "fleet.repo.metadata.result/v1");
  const before = fixture.eventCount();

  // The write reached the registry but the settle did not — the shape a center that died
  // between apply and settle leaves behind. The reconcile operation is the authority that
  // settles it, so that is where the cut has to come from too.
  fixture.owners.keycloak.accessAdmin();
  signInAt(fixture.userRoot, "person-admin");
  const operationId = "unregister-external-write";
  // dec_F01770FD0DCF72683B7C4C7A47/CH5: removal persists a disabled device tombstone.
  const adapter = new KeycloakPolicyAdapter({
      url: fixture.owners.url,
      realm: "harness",
      resourceServerClientId: "harness-center",
    }),
    previous = (await adapter.readNode("center-token", nodeId))!;
  await adapter.deleteNode("center-token", nodeId);
  managedRbacReceiptJournal(fixture.userRoot).append(
    JSON.stringify({
      schema: "harness-access-receipt/v1",
      operationId,
      operation: "node-unregister",
      confirm: true,
      force: true,
      actor: "person-admin",
      authority: { url: "http://127.0.0.1:1", realm: "harness", clientId: "harness-center" },
      phase: "intent",
      expect: { kind: "node", nodeId, version: String(previous.revision + 1), state: "removed" },
      recordedAt: new Date().toISOString(),
    }),
  );
  const reconciled = await fixture.admin(center).run({ operation: "receipt-reconcile", operationId });
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled));

  await peer.closed;
  assert.equal(fixture.eventCount(), before, "nothing was written for the unregistered node");
});

test(
  "temporary center: semantic CLI preview, busy refusal, forced cut and stable reconnect rejection",
  { timeout: 60_000 },
  async (t) => {
    const fixture = await fleetFixture(t);
    t.after(() => fixture.close());
    const center = await fixture.center(),
      nodeId = fixture.subject.nodeId,
      peer = await rawPeer(fixture.track, center.port, fixture.cert, nodeId, "machine-secret");
    fixture.owners.keycloak.accessAdmin();
    signInAt(fixture.userRoot, "person-admin");
    const admin = fixture.admin(center);
    const command = async (flags: string[]) => {
      const args = ["access", "node", "unregister", "--node-id", nodeId, ...flags],
        parsed = parseThinCommand(args, "/temporary-center");
      assert.equal(parsed.ok, true, JSON.stringify(parsed));
      if (!parsed.ok) throw new Error("CLI parse failed");
      const result = await admin.run(parsed.command.action);
      console.log(JSON.stringify({ command: `ha ${args.join(" ")}`, result }));
      return result;
    };
    const preview = await command([]);
    assert.equal(preview.dryRun, true);
    assert.equal(preview.online, true);
    await assert.rejects(
      command(["--confirm", "--expected-version", String(preview.expectedVersion)]),
      (error: unknown) => {
        assert.equal((error as { code: string }).code, "node_busy");
        console.log(JSON.stringify({ command: "ha access node unregister --confirm", code: "node_busy" }));
        return true;
      },
    );
    assert.equal(
      (
        await peer.request({
          schema: "fleet.repo.metadata.get/v1",
          messageId: "still-alive",
          repoId: fixture.subject.repoId,
        })
      ).schema,
      "fleet.repo.metadata.result/v1",
    );
    const result = await command(["--confirm", "--force", "--expected-version", String(preview.expectedVersion)]);
    assert.equal(result.ok, true);
    await peer.closed;
    assert.deepEqual(
      center.status().replicas.filter((row) => row.nodeId === nodeId),
      [],
    );
    await assert.rejects(
      rawPeer(fixture.track, center.port, fixture.cert, nodeId, "machine-secret"),
      (error: unknown) => {
        console.log(JSON.stringify({ reconnect: nodeId, error: String(error) }));
        return /authentication_failed/u.test(String(error));
      },
    );
  },
);

for (const operation of ["node-unregister", "device-remove"] as const) {
  test(`${operation} drains an admitted command before reporting success`, { timeout: 60_000 }, async (t) => {
    const fixture = await fleetFixture(t);
    t.after(() => fixture.close());
    const center = await fixture.center(),
      { nodeId, repoId, taskId } = fixture.subject,
      peer = await rawPeer(fixture.track, center.port, fixture.cert, nodeId, "machine-secret"),
      assigned = await peer.request({ schema: "fleet.repo.metadata.get/v1", messageId: "epoch", repoId });
    assert.equal(assigned.schema, "fleet.repo.metadata.result/v1");
    if (assigned.schema !== "fleet.repo.metadata.result/v1") return;
    const barrier = fixture.blockTaskRelease();
    t.after(barrier.release);
    const pending = peer.request({
      schema: "fleet.task.command/v1",
      messageId: "held-release",
      opId: "held-release",
      repoId,
      taskId,
      writerEpoch: assigned.writerEpoch,
      action: { kind: "task-release", taskId },
      docChanges: null,
      mirrorBaseCut: null,
    });
    await barrier.started;
    assert.equal(center.inspectNode(nodeId).inFlight, 1);
    fixture.owners.keycloak.accessAdmin();
    signInAt(
      fixture.userRoot,
      operation === "device-remove" ? "person-owner" : "person-admin",
      operation === "device-remove" ? [] : ["access-admin"],
    );
    let enteredFence!: () => void,
      settled = false;
    const fenced = new Promise<void>((resolve) => {
        enteredFence = resolve;
      }),
      retirement = createNodeRetirement({
        stateRoot: fixture.stateRoot,
        center: () => center,
        repositories: () => fixture.host.status().repos,
      }),
      controlledAdmin = new AccessAdminService(createIdentitySession(fixture.userRoot), fixture.userRoot, {
        nodeRetirement: {
          ...retirement,
          fence: (id) => {
            const release = retirement.fence(id);
            enteredFence();
            return release;
          },
        },
      });
    const retiring = controlledAdmin
      .run({
        operation,
        nodeId,
        expectedVersion: "1",
        ...(operation === "node-unregister" ? { confirm: true, force: true } : {}),
      })
      .then((result) => {
        assert.equal(center.inspectNode(nodeId).inFlight, 0, "settlement requires every admitted write to finish");
        settled = true;
        return result;
      });
    assert.equal(
      await Promise.race([fenced.then(() => "fenced"), retiring.then(() => "settled")]),
      "fenced",
      "every removal entry must fence before settlement",
    );
    assert.equal(settled, false, "retirement cannot report success while an admitted write is parked");
    assert.equal(center.inspectNode(nodeId).inFlight, 1);
    // The command was admitted before the retirement fence; retirement waits for its canonical result.
    barrier.release();
    await pending;
    const result = await retiring;
    assert.equal(result.ok, true);
    assert.equal(center.inspectNode(nodeId).inFlight, 0);
    await peer.closed;
  });
}

// dec_F01770FD0DCF72683B7C4C7A47: the same TLS connection rechecks a user's device session.
test("Fleet reader frames require an active owner session on every request", { timeout: 60_000 }, async (t) => {
  const fixture = await fleetFixture(t),
    center = await fixture.center();
  let token: string | undefined = undefined;
  const peer = await openPeer({
    port: center.port,
    ca: fixture.cert,
    servername: "localhost",
    nodeId: fixture.subject.nodeId,
    credential: "machine-secret",
    readAccessToken: async () => token,
  });
  t.after(peer.close);
  const read = () =>
    peer.request({
      schema: "fleet.repo.metadata.get/v1",
      messageId: peer.messageId(),
      repoId: fixture.subject.repoId,
    });
  await assert.rejects(read(), { code: "authentication_required" });
  token = await fixture.owners.readAccessToken(fixture.subject.nodeId)();
  const admitted = await read();
  assert.equal(admitted.schema, "fleet.repo.metadata.result/v1");
  assert.equal("personId" in admitted && admitted.personId, "person-owner");
  fixture.owners.keycloak.endInteractiveSession(token);
  await assert.rejects(read(), { code: "human_confirmation_required" });
  fixture.owners.keycloak.interactiveSession("person-owner", fixture.peerSubject.nodeId, fixture.owners.url, token);
  await assert.rejects(read(), { code: "human_confirmation_required" });
  fixture.owners.keycloak.account("person-other");
  // An account claim which does not match its native user remains rejected.
  fixture.owners.keycloak.interactiveSession("person-other", fixture.subject.nodeId, fixture.owners.url, token);
  [...fixture.owners.keycloak.users.values()].find(
    (user) => user.username === "person-other",
  )!.attributes.harness_person_id = ["person-owner"];
  await assert.rejects(read(), { code: "human_confirmation_required" });
  fixture.owners.keycloak.interactiveSession("person-owner", fixture.subject.nodeId, fixture.owners.url, token);
  assert.equal((await read()).schema, "fleet.repo.metadata.result/v1");
});

test("device session failures preserve the admitted replica while repository revocation withholds it", async (t) => {
  const fixture = await fleetFixture(t),
    center = await fixture.center(),
    { repoId, nodeId, taskId } = fixture.subject,
    viewRoot = path.join(fixture.root, "view"),
    viewDir = path.join(viewRoot, "repos", repoId, "views", nodeId);
  const deviceToken = await fixture.owners.readAccessToken(nodeId)();
  let token: string | undefined = deviceToken;
  const stream = {
    port: center.port,
    ca: fixture.cert,
    servername: "localhost",
    nodeId,
    credential: "machine-secret",
    repoId,
    viewRoot,
    diskQuotaBytes: replicaQuota,
    readAccessToken: async () => token,
  };
  const pull = () => catchUpReplica(stream);
  const local = (principalId = "person-owner") =>
    withEdgeReadModel({ viewRoot, repoId, nodeId, principalId }, (projection) => {
      assert.ok(projection.read(taskId).snapshot.task);
      return { outcome: "applied" };
    });
  await pull();
  const original = readReplicaGeneration(viewDir);
  assert.ok(original);
  token = undefined;
  await assert.rejects(pull(), { code: "authentication_required" });
  assert.equal(readReplicaGeneration(viewDir)?.id, original.id);
  token = deviceToken;
  fixture.owners.keycloak.endInteractiveSession(deviceToken);
  await assert.rejects(pull(), { code: "human_confirmation_required" });
  assert.equal(readReplicaGeneration(viewDir)?.id, original.id);
  assert.throws(() => local("person-other"), { code: "authorization_denied" });
  fixture.owners.keycloak.interactiveSession("person-owner", nodeId, fixture.owners.url, deviceToken);
  // Restored device approval can read its admitted cut without a network round trip.
  const offlineRead = () =>
    readEdgeRepository(
      { viewRoot, repoId, nodeId, action: { kind: "task-show", taskId } },
      async () => {
        // Offline reads have no center connection.
        return undefined;
      },
      async () => local(),
    );
  assert.equal((await offlineRead()).outcome, "applied");
  fixture.owners.keycloak.revoke("person-owner", repoId, ["repository-read"]);
  await assert.rejects(runFleetReplicaStream(stream), { code: "authorization_denied" });
  assert.throws(() => readReplicaGeneration(viewDir), { code: "authorization_denied" });
  await assert.rejects(offlineRead(), { code: "authorization_denied" });
  fixture.owners.keycloak.permit("person-owner", repoId, ["repository-read"]);
  await assert.rejects(offlineRead(), { code: "authorization_denied" });
  await pull();
  assert.equal(readReplicaGeneration(viewDir)?.id, original.id);
  assert.equal((await offlineRead()).outcome, "applied");
});

// Starting approval replaces only this device's native consent; no old user token is needed.
test("fresh device approval revokes its prior consent before returning login authority", async (t) => {
  const fixture = await fleetFixture(t),
    center = await fixture.center();
  let accessToken = `device-token-${fixture.subject.nodeId}`;
  const connectPeer = (nodeId: string) => ({
    port: center.port,
    ca: fixture.cert,
    servername: "localhost",
    nodeId,
    credential: "machine-secret",
  });
  let a = await openPeer({
    ...connectPeer(fixture.subject.nodeId),
    readAccessToken: async () => accessToken,
  });
  const b = await openPeer({
    ...connectPeer(fixture.peerSubject.nodeId),
    readAccessToken: fixture.owners.readAccessToken(fixture.peerSubject.nodeId),
  });
  t.after(a.close);
  t.after(b.close);
  const read = (peer: typeof a) =>
    peer.request({ schema: "fleet.repo.metadata.get/v1", messageId: peer.messageId(), repoId: fixture.subject.repoId });
  assert.equal((await read(a)).schema, "fleet.repo.metadata.result/v1");
  const authority = await readFleetLoginAuthorityClient({
    ...connectPeer(fixture.subject.nodeId),
    resetSession: true,
    authorityClientField: AUTHORITY_CLIENT_ID_FIELD,
  });
  assert.equal(authority.clientId, `harness-node-${fixture.subject.nodeId}`);
  await assert.rejects(read(a), { code: "human_confirmation_required" });
  assert.equal((await read(b)).schema, "fleet.repo.metadata.result/v1");
  accessToken = `fresh-device-token-${fixture.subject.nodeId}`;
  fixture.owners.keycloak.interactiveSession("person-owner", fixture.subject.nodeId, fixture.owners.url, accessToken);
  a.close();
  a = await openPeer({
    ...connectPeer(fixture.subject.nodeId),
    readAccessToken: async () => accessToken,
  });
  t.after(a.close);
  assert.equal((await read(a)).schema, "fleet.repo.metadata.result/v1");
});

const settledCount = 2_000;
const foreignUnsettledCount = 300;

test("node retirement reports only that node's held lifecycle reservations in a large history", async () => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const store = makeTaskEventStore({ repoId: "node-retirement-bounded", rootDir }),
      projection = makeTaskProjection({ rootDir, eventStore: store });
    projection.catchUp();
    const projectionPath = projection.path;
    projection.close();

    // Fold the canonical reducer into the real projection: 2,000 closed groups, 300 foreign
    // active groups, two held slots for this node, and one stop-proven slot awaiting outcome.
    const db = new DatabaseSync(projectionPath);
    const add = (runtimeSessionId: string, nodeId: string, terminal?: "X" | "O") => {
      const options = { source: { kind: "node" as const, nodeId }, instanceId: "deepseek-worker" };
      projectDispatchLifecycleEvent(db, lifecycleEvent("R", runtimeSessionId, options));
      projectDispatchLifecycleEvent(db, lifecycleEvent("S", runtimeSessionId, options));
      if (terminal) projectDispatchLifecycleEvent(db, lifecycleEvent(terminal, runtimeSessionId, options));
    };
    db.exec("BEGIN");
    for (let index = 0; index < settledCount; index += 1)
      add(`runtime-settled-${String(index).padStart(5, "0")}`, "node-a", "O");
    for (let index = 0; index < foreignUnsettledCount; index += 1)
      add(`runtime-foreign-${String(index).padStart(5, "0")}`, "node-b");
    for (const runtimeSessionId of ["runtime-open-node-a-1", "runtime-open-node-a-2"]) add(runtimeSessionId, "node-a");
    add("runtime-exited-open-node-a", "node-a", "X");
    db.exec("COMMIT");
    db.close();

    const retirement = createNodeRetirement({
        stateRoot: rootDir,
        repositories: () => [{ repoId: "node-retirement-bounded", rootDir, state: "attached" }],
      }),
      snapshot = retirement.inspect("node-a");

    assert.deepEqual(
      snapshot.executions.map(({ runtimeSessionId }) => runtimeSessionId),
      ["runtime-open-node-a-1", "runtime-open-node-a-2"],
      "the report is sized by node-a's unsettled sessions, not its 2,000 settled sessions or node-b's 300",
    );
    assert.deepEqual(snapshot.leases, []);
    await store.drain();
  });
});

// Consolidated from fleet-declaration-lifecycle.integration.test.ts
test(
  "remote-edge CLI completes a baseline lifecycle with independent review and interactive consent",
  { timeout: 120_000 },
  fleetDeclarationLifecycleCases.case_1,
);

// Consolidated from fleet-node-session-status.integration.test.ts
test(
  "real TLS session facts survive disconnect and restart, isolate nodes, and preserve the latest failure",
  { timeout: 60_000 },
  fleetNodeSessionStatusCases.case_1,
);
test(
  "authenticated replication rejection preserves the upgrade code and timestamp",
  { timeout: 60_000 },
  fleetNodeSessionStatusCases.case_2,
);
test(
  "fleet overview is a viewer Policy action and repository-read alone cannot authorize it",
  { timeout: 60_000 },
  fleetNodeSessionStatusCases.case_3,
);
test(
  "an edge-reported center upgrade failure keeps its code in the center overview",
  { timeout: 60_000 },
  fleetNodeSessionStatusCases.case_4,
);
test(
  "pre-observation nodes are offline without inventing build, online time or failures",
  { timeout: 60_000 },
  fleetNodeSessionStatusCases.case_5,
);
test(
  "a connected replica waiting for install ACK exposes its exact phase and progress time",
  { timeout: 60_000 },
  fleetNodeSessionStatusCases.case_6,
);
test(
  "a rejected interactive session is visible before any slot ACK and creates no backup",
  { timeout: 60_000 },
  fleetNodeSessionStatusCases.case_7,
);

// Consolidated from fleet-resume-admission.integration.test.ts
test(
  "center resume admission retains source identity and consumes it once across two TLS sessions of the lease-holding node",
  { timeout: 60_000 },
  fleetResumeAdmissionCases.case_1,
);

// Consolidated from fleet-center-admission.integration.test.ts
test(
  "upload staging follows a repo that attaches after the listener started",
  { timeout: 30_000 },
  fleetCenterAdmissionCases.case_1,
);
test("upload staging is refused once an attached repo detaches", { timeout: 30_000 }, fleetCenterAdmissionCases.case_2);
