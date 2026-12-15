import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type TestContext } from "node:test";
type CaseFn = (t: TestContext) => void | Promise<void>;
import { sha256Text, type AgentDefinitionSnapshot } from "@harness-anything/kernel";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instances.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { applyFleetMirrorCut } from "../src/daemon-host/fleet-edge-mirror.ts";
import { catchUpReplica, startResidentReplicaSync } from "./replica-catch-up.fixture.ts";
import { registerBootstrappedDaemonRepo, registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { readRuntimeExecutionPrincipal } from "../src/daemon-host/runtime-execution-principal-store.ts";
import { fleetFixture, initRepo, localAuthFixture, git } from "./fleet-runtime-recovery.fixtures.ts";
import { recordStoppedFixtureContainment, syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { FLEET_FRAME_BYTES, type FleetFrameV1 } from "../src/daemon-host/fleet/command-protocol.ts";
import {
  FleetRemoteError,
  readFleetOperationalClient,
  readFleetRepositoryMetadataClient,
  runFleetWriteClient,
} from "../src/daemon-host/fleet/peer.ts";
import { parseDaemonReadResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import { rawPeer, replicaQuota } from "./fleet-tls-session.fixture.ts";
import { waitForFleetPublication } from "./fleet-store.fixture.ts";

function fixtureProbeExecutable(rootDir: string): string {
  if (process.platform !== "win32") return "/usr/bin/true";
  const binDir = path.join(rootDir, "fixture-bin");
  mkdirSync(binDir, { recursive: true });
  const stub = path.join(binDir, "codex-probe-ok.cmd");
  writeFileSync(stub, "@exit /b 0\r\n", "utf8");
  return stub;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export const case_1: CaseFn = async (suite) => {
  // Event replay starts before the lease is taken. All later cases use the same
  // execution and replica, with distinct document paths and request ids.
  const fixture = await fleetFixture(suite, ["tasks/task-fleet-fleet"], [], "local", undefined, undefined, false);
  const { repoId, nodeId, taskId, executionId } = fixture.subject;
  const centerHost = { ...fixture.host };
  const disconnectedSettled = deferred();
  const center = await fixture.hold(
    listenFleetTls({
      host: centerHost,
      stateRoot: fixture.stateRoot,
      ...fixture.writerOptions,
      key: fixture.key,
      cert: fixture.cert,
      replicaDiskQuotaBytes: replicaQuota,
      authenticate: (node, secret) => [nodeId, "node-two"].includes(node) && secret === "machine-secret",
      nodeOwner: fixture.owners.nodeOwner,
      verifyHuman: fixture.owners.verifyHuman,
      authenticateExecutionPrincipal: fixture.owners.authenticateExecutionPrincipal,
      loginAuthority: (node) => ({ url: fixture.owners.url, realm: "harness", clientId: `harness-node-${node}` }),
      onError: (entry) => {
        if (entry.messageId === "first") disconnectedSettled.resolve();
      },
    }),
  );
  const connection = {
    port: center.port,
    ca: fixture.cert,
    nodeId,
    credential: "machine-secret",
    repoId,
  };
  const ownerPeer = { ...connection, readAccessToken: fixture.owners.readAccessToken(nodeId) };
  const viewRoot = path.join(fixture.root, "escalation-edge-view");
  const replica = { ...ownerPeer, viewRoot, diskQuotaBytes: replicaQuota };
  const resident = startResidentReplicaSync(replica);
  fixture.track(resident.close);

  await suite.test(
    "Fleet event subscription resumes across connections and carries complete multi-frame pages",
    { timeout: 45_000 },
    async () => {
      fixture.owners.keycloak.account("person-event-reader");
      fixture.owners.keycloak.permit("person-event-reader", repoId, ["repository-read"]);
      fixture.owners.keycloak.interactiveSession(
        "person-event-reader",
        nodeId,
        fixture.owners.url,
        "reader-token",
        "web-bff",
      );

      const peer = { ...connection, servername: "localhost" },
        request = (payload: Readonly<Record<string, unknown>>, token?: string) =>
          readFleetOperationalClient({
            ...peer,
            method: "repo.events.read",
            payload,
            readAccessToken: async () => token,
          }),
        read = async (payload: Readonly<Record<string, unknown>>) =>
          parseDaemonReadResult("repo.events.read", await request(payload, "reader-token"));

      const initial = await read({ afterRevision: 0, limit: 500 });
      assert.equal(initial.headRevision, fixture.eventCount());
      assert.equal(initial.hasMore, false);
      const append = async (number: number) => {
        const receipt = await fixture.host.run(
          repoId,
          {
            kind: "fact-record",
            taskId,
            statement: `Fleet replay batch ${number} ${"a".repeat(24_000)}`,
            evidenceSource: "synthetic event subscription fixture",
            confidence: "high",
            memoryClass: "episodic",
            memoryTags: [],
          },
          fixture.auth,
        );
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        return receipt.opId;
      };

      for (let i = 0; i < 5; i++) await append(i);
      const first = await read({ afterRevision: initial.nextAfterRevision, limit: 1 });
      assert.equal(first.events.length, 1);
      assert.equal(first.hasMore, true);
      await append(5);
      const resumed = await read({ afterRevision: first.nextAfterRevision, limit: 500 });
      assert.ok(Buffer.byteLength(JSON.stringify(resumed)) > FLEET_FRAME_BYTES);
      assert.equal(resumed.hasMore, false);
      const local = await fixture.host.read(
        repoId,
        "repo.events.read",
        {
          afterRevision: initial.nextAfterRevision,
          limit: 500,
        },
        fixture.auth,
      );
      assert.deepEqual([...first.events, ...resumed.events], local.events);
      assert.equal(new Set(local.events.map((event) => event.opId)).size, local.events.length);

      const tail = resumed.nextAfterRevision;
      const idle = await read({ afterRevision: tail, limit: 1, waitMs: 5_100 });
      assert.deepEqual(idle.events, []);
      assert.equal(idle.headRevision, tail);
      assert.equal(idle.nextAfterRevision, tail);

      const [woken, opId] = await Promise.all([read({ afterRevision: tail, limit: 1, waitMs: 10_000 }), append(6)]);
      assert.equal(woken.events[0]?.opId, opId);

      const sentTokens: (string | undefined)[] = [],
        rotated = await readFleetOperationalClient({
          ...peer,
          method: "repo.events.read",
          payload: { afterRevision: 0, limit: 1 },
          readAccessToken: async (rejectedAccessToken) => {
            sentTokens.push(rejectedAccessToken);
            return rejectedAccessToken ? "reader-token" : "center-rejected-token";
          },
        });
      assert.deepEqual(sentTokens, [undefined, "center-rejected-token"]);
      assert.equal((rotated.events as readonly unknown[]).length, 1);

      let unchangedTokenReads = 0;
      await assert.rejects(
        readFleetOperationalClient({
          ...peer,
          method: "repo.events.read",
          payload: { afterRevision: 0, limit: 1 },
          readAccessToken: async () => {
            unchangedTokenReads += 1;
            return "center-rejected-token";
          },
        }),
        (error: unknown) => error instanceof FleetRemoteError && error.code === "human_confirmation_required",
      );
      assert.equal(unchangedTokenReads, 2, "an unchanged rejected access token must not trigger another request");

      await assert.rejects(
        request({ afterRevision: 0, limit: 1 }),
        (error: unknown) => error instanceof FleetRemoteError && error.code === "authentication_required",
      );
      await assert.rejects(read({ afterRevision: woken.headRevision + 1, limit: 1 }), { code: "invalid_cursor" });
      await assert.rejects(read({ afterRevision: 0, limit: 501 }), { code: "invalid_request" });
    },
  );

  await catchUpReplica(replica);
  const started = await fixture.host.run(repoId, { kind: "task-start", taskId, executionId }, fixture.auth);
  assert.equal(started.outcome, "applied", JSON.stringify(started));
  await waitForFleetPublication(fixture.host, repoId, started.opId, fixture.auth, 15_000);

  // The subtest owns its sockets and mock. A timeout also releases any blocked reads.
  function openPeer(t: TestContext, node = nodeId) {
    return rawPeer((close) => t.after(close), center.port, fixture.cert, node, "machine-secret");
  }

  function publishContext(logical: string, body: string) {
    mkdirSync(path.join(fixture.repo, "harness/context"), { recursive: true });
    writeFileSync(path.join(fixture.repo, "harness", logical), body);
    return fixture.host.run(repoId, { kind: "doc-submit", paths: [logical] }, localAuthFixture());
  }

  function docShow(writerEpoch: number, defaultPath: string) {
    return (messageId: string, documentPath = defaultPath): FleetFrameV1 => ({
      schema: "fleet.task.command/v1",
      messageId,
      opId: `op-${messageId}`,
      repoId,
      taskId,
      writerEpoch,
      action: { kind: "doc-show", path: documentPath },
      docChanges: null,
      mirrorBaseCut: null,
    });
  }

  await suite.test(
    "real doc-show admission shares a node budget across TLS sessions and releases after delivery",
    { timeout: 30_000 },
    async (t) => {
      // Repository context is readable by both nodes without borrowing node-one's task lease.
      const healthyPath = "context/healthy.md";
      const healthyBody = "# Healthy node\n";
      const published = await publishContext(healthyPath, healthyBody);
      assert.equal(published.outcome, "applied", JSON.stringify(published));
      const release = deferred();
      t.after(release.resolve);
      const entered = [deferred(), deferred(), deferred()];
      let calls = 0;
      let failRead = false;
      t.mock.method(centerHost, "run", async (...args: Parameters<typeof fixture.host.run>) => {
        if (args[1].kind === "doc-show" && failRead) throw new Error("injected reader failure");
        if (args[1].kind === "doc-show" && args[2]?.nodePrincipal?.nodeId === fixture.subject.nodeId) {
          entered[calls++]?.resolve();
          await release.promise;
        }
        return fixture.host.run(...args);
      });
      const peers = await Promise.all(Array.from({ length: 3 }, () => openPeer(t)));
      const healthy = await openPeer(t, "node-two");
      const metadata = await peers[0]!.request({
        schema: "fleet.repo.metadata.get/v1",
        messageId: "metadata",
        repoId: fixture.subject.repoId,
      });
      assert.equal(metadata.schema, "fleet.repo.metadata.result/v1");
      if (metadata.schema !== "fleet.repo.metadata.result/v1") throw new Error("metadata required");
      const command = docShow(metadata.writerEpoch, `${fixture.packagePath}/task_plan.md`);
      const first = peers[0]!.request(command("first"));
      await entered[0]!.promise;
      const second = peers[1]!.request(command("second"));
      await entered[1]!.promise;
      const third = peers[2]!.request(command("third"));
      const refused = await Promise.race([third, entered[2]!.promise.then(() => "third entered writer")]);
      assert.notEqual(
        refused,
        "third entered writer",
        "over-budget doc-show must be refused before the writer reads content",
      );
      assert.equal(typeof refused, "object");
      if (typeof refused !== "object") throw new Error("error frame expected");
      assert.equal(refused.schema, "fleet.error/v1");
      if (refused.schema !== "fleet.error/v1") throw new Error(JSON.stringify(refused));
      assert.equal(refused.code, "busy");
      assert.equal(refused.retryable, true);
      assert.match(refused.message, /node.*bulkTransfers/u);
      // Another node and the receipt control path progress while node-one's readers are parked.
      const completed = await healthy.request(command("healthy", healthyPath));
      assert.equal(completed.schema, "fleet.task.result/v1");
      if (completed.schema !== "fleet.task.result/v1") throw new Error(JSON.stringify(completed));
      assert.equal(completed.outcome, "applied", JSON.stringify(completed));
      assert.equal(completed.receipt?.evidence, healthyBody);
      const control = await peers[2]!.request({
        schema: "fleet.receipt.get/v1",
        messageId: "control",
        repoId: fixture.subject.repoId,
        opId: "op-first",
      });
      assert.equal(control.schema, "fleet.receipt.result/v1");
      peers[0]!.close();
      await peers[0]!.closed;
      // A closed socket does not release a reader which is still doing work.
      assert.equal((await peers[2]!.request(command("still-running"))).schema, "fleet.error/v1");
      release.resolve();
      await disconnectedSettled.promise;
      void first; // This closed raw peer has no response waiter completion; server settlement is observed above.
      assert.equal((await second).schema, "fleet.task.result/v1");
      // Both successful delivery and disconnected preparation release their leases.
      const again = await peers[2]!.request(command("again"));
      assert.equal(again.schema, "fleet.task.result/v1");
      assert.equal(calls, 3);
      // Failed preparation must release too: two failures cannot consume both node slots.
      failRead = true;
      for (const id of ["failure-one", "failure-two"]) {
        const failed = await peers[2]!.request(command(id));
        assert.equal(failed.schema, "fleet.error/v1");
        if (failed.schema !== "fleet.error/v1") throw new Error(JSON.stringify(failed));
        assert.equal(failed.code, "handler_failed");
      }
      failRead = false;
      for (const id of ["missing-one", "missing-two"]) {
        const frame = command(id);
        if (frame.schema !== "fleet.task.command/v1") throw new Error("command expected");
        const missing = await peers[2]!.request({ ...frame, action: { kind: "doc-show", path: "context/missing.md" } });
        assert.equal(missing.schema, "fleet.task.result/v1");
        if (missing.schema !== "fleet.task.result/v1") throw new Error(JSON.stringify(missing));
        assert.equal(missing.outcome, "op_rejected");
      }
      assert.equal((await peers[2]!.request(command("after-failure"))).schema, "fleet.task.result/v1");
    },
  );

  await suite.test(
    "repo.task.read doc-show shares pre-read bulkTransfers budget with fleet.task.command and streams >96KiB concurrently without double-charging",
    { timeout: 30_000 },
    async (t) => {
      const largePath = "context/large-budget-doc.md";
      const largeBody = `# Large Budget Doc\n\n${"0123456789abcdef".repeat(8 * 1024)}\n`;
      assert.ok(Buffer.byteLength(largeBody) > FLEET_FRAME_BYTES);
      const published = await publishContext(largePath, largeBody);
      assert.equal(published.outcome, "applied", JSON.stringify(published));

      let holdReads = true;
      let release = deferred();
      t.after(() => release.resolve());
      let entered = [deferred(), deferred(), deferred()];
      let calls = 0;
      let failRead = false;
      t.mock.method(centerHost, "run", async (...args: Parameters<typeof fixture.host.run>) => {
        if (args[1].kind === "doc-show" && failRead) throw new Error("injected operational read failure");
        if (args[1].kind === "doc-show" && holdReads && args[2]?.nodePrincipal?.nodeId === fixture.subject.nodeId) {
          entered[calls++]?.resolve();
          await release.promise;
        }
        return fixture.host.run(...args);
      });
      const peers = await Promise.all(Array.from({ length: 3 }, () => openPeer(t)));
      const metadata = await peers[0]!.request({
        schema: "fleet.repo.metadata.get/v1",
        messageId: "metadata",
        repoId: fixture.subject.repoId,
      });
      assert.equal(metadata.schema, "fleet.repo.metadata.result/v1");
      if (metadata.schema !== "fleet.repo.metadata.result/v1") throw new Error("metadata required");

      const taskCmdDocShow = docShow(metadata.writerEpoch, largePath);
      const opReadDocShow = (messageId: string, documentPath = largePath): FleetFrameV1 => ({
        schema: "fleet.operational.read/v1",
        messageId,
        repoId: fixture.subject.repoId,
        method: "repo.task.read",
        payload: { action: { kind: "doc-show", path: documentPath } },
      });

      // Mixed ingress across connections: 1 via fleet.task.command/v1 + 1 via fleet.operational.read/v1 (repo.task.read).
      const first = peers[0]!.request(taskCmdDocShow("mixed-1"));
      await entered[0]!.promise;
      const second = peers[1]!.request(opReadDocShow("mixed-2"));
      await entered[1]!.promise;

      // 3rd request over repo.task.read must be refused with busy BEFORE reading document body.
      const thirdOpRead = await Promise.race([
        peers[2]!.request(opReadDocShow("mixed-3-op")),
        entered[2]!.promise.then(() => "third entered writer" as const),
      ]);
      assert.notEqual(thirdOpRead, "third entered writer");
      assert.equal(typeof thirdOpRead, "object");
      if (typeof thirdOpRead !== "object") throw new Error("error frame expected");
      assert.equal(thirdOpRead.schema, "fleet.error/v1");
      if (thirdOpRead.schema !== "fleet.error/v1") throw new Error(JSON.stringify(thirdOpRead));
      assert.equal(thirdOpRead.code, "busy");
      assert.equal(thirdOpRead.retryable, true);
      assert.match(thirdOpRead.message, /node.*bulkTransfers/u);

      // Release both >96 KiB readers simultaneously: both must complete chunked transfer without double-charging bulkTransfers.
      release.resolve();
      const [firstReply, secondReply] = await Promise.all([first, second]);
      assert.equal(firstReply.schema, "fleet.task.result/v1");
      if (firstReply.schema !== "fleet.task.result/v1") throw new Error(JSON.stringify(firstReply));
      assert.equal(firstReply.receipt?.evidence, largeBody);
      assert.equal(secondReply.schema, "fleet.operational.read.result/v1");
      if (secondReply.schema !== "fleet.operational.read.result/v1") throw new Error(JSON.stringify(secondReply));
      assert.equal(secondReply.result.evidence, largeBody);
      assert.equal(calls, 2);

      // Reverse mixed ingress: 2 slots held via repo.task.read -> 3rd via fleet.task.command/v1 is refused with busy.
      release = deferred();
      entered = [deferred(), deferred(), deferred()];
      calls = 0;
      const op1 = peers[0]!.request(opReadDocShow("op-1"));
      await entered[0]!.promise;
      const op2 = peers[1]!.request(opReadDocShow("op-2"));
      await entered[1]!.promise;
      const thirdCmd = await Promise.race([
        peers[2]!.request(taskCmdDocShow("op-3-cmd")),
        entered[2]!.promise.then(() => "third entered writer" as const),
      ]);
      assert.notEqual(thirdCmd, "third entered writer");
      assert.equal(typeof thirdCmd, "object");
      if (typeof thirdCmd !== "object") throw new Error("error frame expected");
      assert.equal(thirdCmd.schema, "fleet.error/v1");
      if (thirdCmd.schema !== "fleet.error/v1") throw new Error(JSON.stringify(thirdCmd));
      assert.equal(thirdCmd.code, "busy");
      assert.equal(thirdCmd.retryable, true);
      release.resolve();
      const [op1Reply, op2Reply] = await Promise.all([op1, op2]);
      assert.equal(op1Reply.schema, "fleet.operational.read.result/v1");
      assert.equal(op2Reply.schema, "fleet.operational.read.result/v1");
      if (op1Reply.schema === "fleet.operational.read.result/v1") assert.equal(op1Reply.result.evidence, largeBody);
      if (op2Reply.schema === "fleet.operational.read.result/v1") assert.equal(op2Reply.result.evidence, largeBody);

      // Failed repo.task.read doc-show must release its reservation too.
      holdReads = false;
      failRead = true;
      for (const id of ["op-fail-1", "op-fail-2"]) {
        const failed = await peers[2]!.request(opReadDocShow(id));
        assert.equal(failed.schema, "fleet.error/v1");
        if (failed.schema !== "fleet.error/v1") throw new Error(JSON.stringify(failed));
        assert.equal(failed.code, "handler_failed");
      }
      failRead = false;
      const afterFailure = await peers[2]!.request(opReadDocShow("op-after-failure"));
      assert.equal(afterFailure.schema, "fleet.operational.read.result/v1");
      if (afterFailure.schema === "fleet.operational.read.result/v1")
        assert.equal(afterFailure.result.evidence, largeBody);
    },
  );

  await suite.test(
    "edge doc writes tolerate unrelated center writes and reject changed documents atomically",
    async () => {
      const base = (await readFleetRepositoryMetadataClient(ownerPeer)).baseLedgerSha,
        write = (changes: readonly { path: string; body: string; baseBlobSha256: string | null }[]) =>
          runFleetWriteClient({
            ...ownerPeer,
            baseLedgerSha: base,
            channel: "collaborator",
            executionId: null,
            changes,
          });
      const other = await write([{ path: "context/other.md", body: "# Other\n", baseBlobSha256: null }]);
      assert.equal(other.center.outcome, "applied", JSON.stringify(other));
      const target = await write([{ path: "context/target.md", body: "# Target\n", baseBlobSha256: null }]);
      assert.equal(target.center.outcome, "applied", JSON.stringify(target));
      const conflict = await write([
        { path: "context/untouched.md", body: "# Must not land\n", baseBlobSha256: null },
        { path: "context/target.md", body: "# Stale candidate\n", baseBlobSha256: null },
      ]);
      assert.equal(conflict.center.outcome, "op_rejected", JSON.stringify(conflict));
      assert.equal(conflict.center.code, "base_blob_changed");
      assert.match(String(conflict.center.receipt?.rejectionExplanation), /concurrent.*document/iu);
      assert.match(String(conflict.center.receipt?.rejectionExplanation), /sync|resolve/iu);
      const absent = await fixture.host.run(
        fixture.subject.repoId,
        { kind: "doc-show", path: "context/untouched.md" },
        fixture.auth,
      );
      assert.equal(absent.code, "document_not_found", JSON.stringify(absent));
      const updated = await write([
        { path: "context/target.md", body: "# Fresh candidate\n", baseBlobSha256: sha256Text("# Target\n") },
      ]);
      assert.equal(updated.center.outcome, "applied", JSON.stringify(updated));
    },
  );

  await suite.test(
    "an edge worker escalation reaches its runtime owner and blocks without redispatch",
    { timeout: 90_000 },
    async () => {
      const edgeRoot = path.join(fixture.root, "escalation-edge"),
        edgeUserRoot = path.join(fixture.root, "escalation-edge-user"),
        localAuth = localAuthFixture(),
        runtimeDefinition: AgentDefinitionSnapshot = {
          schema: "agent-definition-snapshot/v1",
          configVersion: 1,
          instanceId: "edge-escalation-codex",
          installationId: "edge-escalation-installation",
          kindId: "codex",
          providerId: "openai",
          model: "gpt-5.6-sol",
          reasoningEffort: "high",
          endpointKind: "official",
          baseUrlHash: null,
          authMode: "subscription",
        },
        runtimeInstallation: RuntimeInstallationWitness = {
          installationId: runtimeDefinition.installationId,
          kindId: runtimeDefinition.kindId,
          executablePath: fixtureProbeExecutable(fixture.root),
          version: "1.0.0",
          observedAt: "2026-08-23T00:00:00.000Z",
        },
        launchedInstances: string[] = [],
        launchedPrompts: string[] = [];
      let launchedCredential: string | null = null;
      mkdirSync(path.join(edgeRoot, "harness"), { recursive: true });
      initRepo(edgeRoot);
      writeFileSync(
        path.join(edgeRoot, "harness/harness.yaml"),
        readFileSync(path.join(fixture.repo, "harness/harness.yaml")),
      );
      git(edgeRoot, "add", "harness");
      git(edgeRoot, "commit", "-qm", "edge harness");
      await catchUpReplica(replica);
      assert.equal(applyFleetMirrorCut(viewRoot, fixture.subject.repoId, edgeRoot, "pull").outcome, "applied");
      const edgeConfig = {
        repoId,
        host: "127.0.0.1",
        port: center.port,
        caPath: fixture.certFile,
        nodeId,
        credential: connection.credential,
        viewRoot,
        quotaBytes: replicaQuota,
      };
      writeFleetEdgeConfig(edgeUserRoot, repoId, edgeConfig);
      registerBootstrappedDaemonRepo({
        canonicalRoot: edgeRoot,
        repoId: fixture.subject.repoId,
        mode: "remote-edge",
        userRoot: edgeUserRoot,
        createConvenienceLinks: false,
      });
      fixture.owners.signIn(edgeUserRoot, fixture.subject.nodeId, edgeRoot);

      // Transfer the same view to the edge daemon without competing sync streams.
      await resident.close();
      const edgeHost = await openDaemonHost({
        daemonId: "fleet-escalation-edge",
        userRoot: edgeUserRoot,
        runtimeDiscover: () => [runtimeInstallation],
        runtimeLaunch: (prepared, persistence) => {
          if (!prepared.prompt.includes("Unbound fleet session")) {
            launchedInstances.push(prepared.definition.instanceId);
            launchedPrompts.push(prepared.prompt);
            launchedCredential = prepared.env.HARNESS_EXECUTION_CREDENTIAL ?? null;
          }
          const pid = syntheticStoppedPid();
          recordStoppedFixtureContainment(persistence, pid);
          return {
            pid,
            onOutput: () => undefined,
            onErrorOutput: () => undefined,
            onExit: () => undefined,
            terminate: () => undefined,
          };
        },
      });
      fixture.track(() => edgeHost.close());
      await edgeHost.attachmentsSettled();
      await registerFixtureRuntimeInstance(
        edgeHost,
        fixture.subject.repoId,
        localAuth,
        {
          instanceId: runtimeDefinition.instanceId,
          name: "Edge escalation worker",
          kindId: runtimeDefinition.kindId,
          installationId: runtimeDefinition.installationId,
          providerId: runtimeDefinition.providerId,
          models: [runtimeDefinition.model],
          codex: { reasoningEffort: runtimeDefinition.reasoningEffort },
          authMode: runtimeDefinition.authMode,
        },
        { allowHost: fixture.host },
      );
      await catchUpReplica(replica);

      const spawned = await edgeHost.fleet.edgeRuntime(
        {
          ...edgeConfig,
          workspaceRoot: edgeRoot,
          method: "repo.agentRuntime.spawn",
          action: {
            runtimeInstanceId: runtimeDefinition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Escalate an owner decision.",
            taskId: fixture.subject.taskId,
            dispatchKey: "edge-task-escalation",
          },
        },
        localAuth,
      );
      assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
      const credential = launchedCredential ?? String(spawned.executionCredential ?? "");
      assert.ok(credential, "edge dispatch must receive a scoped execution credential");
      assert.equal(launchedInstances.length, 1);

      const question = "May this edge worker change the shared fleet transport?",
        action = {
          kind: "task-escalate",
          taskId: fixture.subject.taskId,
          question,
          options: ["Keep the boundary", "Ask the owner to change it"],
          recommendation: "Keep the boundary",
          reason: "The shared transport is outside this worker task.",
        };
      const invokeWorkerCommand = async (executionCredential: string | undefined, taskAction: typeof action) => {
        const rpc = createJsonRpcProtocolServer({
          host: edgeHost,
          build: { commit: null },
          authContext: localAuth,
          executionPrincipal: async (candidate) => {
            const principal = readRuntimeExecutionPrincipal(edgeRoot, candidate);
            if (!principal)
              throw Object.assign(new Error("Execution credential is unavailable."), {
                code: "execution_credential_rejected",
              });
            return principal;
          },
          sessionPrincipal: (method, params) => edgeHost.sessionPrincipal(localAuth, method, params),
          emit: async () => undefined,
        });
        try {
          await rpc.handle({
            jsonrpc: "2.0",
            id: 0,
            method: "protocol.hello",
            params: {
              protocolVersion: currentDaemonProtocolVersion,
              ...(executionCredential ? { executionCredential } : {}),
            },
          });
          const response = await rpc.handle({
            jsonrpc: "2.0",
            id: 1,
            method: "repo.task.run",
            params: { repo: { repoId: fixture.subject.repoId }, payload: { action: taskAction } },
          });
          assert.ok(response && !Array.isArray(response) && "result" in response, JSON.stringify(response));
          return response.result as Record<string, unknown>;
        } finally {
          rpc.close();
        }
      };

      const noCredential = await invokeWorkerCommand(undefined, action),
        crossTask = await invokeWorkerCommand(credential, { ...action, taskId: "task-outside-dispatch" });
      assert.equal(noCredential.outcome, "op_rejected", JSON.stringify(noCredential));
      assert.equal(noCredential.code, "execution_credential_rejected", JSON.stringify(noCredential));
      assert.equal(crossTask.outcome, "op_rejected", JSON.stringify(crossTask));
      assert.equal(crossTask.code, "execution_credential_rejected", JSON.stringify(crossTask));

      const escalated = await invokeWorkerCommand(credential, action);
      assert.equal(escalated.outcome, "applied", JSON.stringify(escalated));
      assert.deepEqual(
        {
          outcome: (escalated.edgeCancellation as Record<string, unknown> | undefined)?.outcome,
          detail: (escalated.edgeCancellation as Record<string, unknown> | undefined)?.detail,
        },
        { outcome: "pending", detail: "requested" },
        JSON.stringify(escalated),
      );

      const runtimeSessionId = String(spawned.runtimeSessionId),
        settled = await fixture.host.awaitRuntimeSessions(
          fixture.subject.repoId,
          { runtimeSessionIds: [runtimeSessionId], mode: "any" },
          fixture.auth,
        ),
        tasks = await fixture.host.read(fixture.subject.repoId, "repo.tasks.list", {}, fixture.auth),
        taskStatus = tasks.rows.find((row) => row.taskId === fixture.subject.taskId)?.snapshot.task?.status;
      assert.equal(settled.outcome, "stopped", JSON.stringify(settled));
      assert.equal(taskStatus, "blocked");
      const dispatchRead = await fixture.host.read(
        fixture.subject.repoId,
        "repo.task.dispatches",
        { taskIds: [fixture.subject.taskId] },
        fixture.auth,
      );
      assert.equal(dispatchRead.dispatches.length, 1, "escalation must stop before automatic redispatch");
      assert.equal(dispatchRead.dispatches[0]?.classification, "awaiting_ruling", JSON.stringify(dispatchRead));
      assert.equal(launchedInstances.length, 1, "the blocked task must not launch another edge runtime");
      assert.deepEqual(dispatchRead.dispatches[0]?.ruling, {
        question,
        options: ["Keep the boundary", "Ask the owner to change it"],
        path: `tasks/task-fleet-fleet/artifacts/rulings/${String(spawned.dispatchId)}.md`,
      });
      assert.equal(
        tasks.rows.find((row) => row.taskId === fixture.subject.taskId)?.snapshot.executions[0]?.state,
        "active",
      );
      // The owner's ordinary artifact writes still require the task lease on this channel.
      const refused = await fixture.host.run(
        fixture.subject.repoId,
        {
          kind: "task-artifact-add",
          taskId: fixture.subject.taskId,
          destination: `rulings/${String(spawned.dispatchId)}.resolution.md`,
          content: "An ordinary artifact cannot answer the ruling.",
        },
        fixture.auth,
      );
      assert.equal(refused.outcome, "op_rejected", JSON.stringify(refused));
      assert.equal(refused.code, "task_docs_require_task_command", JSON.stringify(refused));
      const afterRefusal = await fixture.host.read(
        fixture.subject.repoId,
        "repo.tasks.runtimeContext.read",
        { taskId: fixture.subject.taskId },
        fixture.auth,
      );
      assert.equal(afterRefusal.snapshot.task?.status, "blocked");
      assert.equal(afterRefusal.escalationContext, null);
      const executionId = afterRefusal.snapshot.executions.find((entry) => entry.state === "active")?.executionId;
      assert.ok(executionId);

      // Pin the edge's materialization policy before the answer exists so a background pull
      // can advance its replica cut without exposing the resolution on disk.
      const materialization = await edgeHost.run(
        fixture.subject.repoId,
        { kind: "settings-update", taskMaterializationPolicy: "none" },
        localAuthFixture(),
      );
      assert.equal(materialization.outcome, "applied", JSON.stringify(materialization));

      const resolved = await fixture.host.run(
        fixture.subject.repoId,
        {
          kind: "task-escalation-resolve",
          taskId: fixture.subject.taskId,
          dispatchId: String(spawned.dispatchId),
          answer: "Keep the boundary.",
        },
        fixture.auth,
      );
      assert.equal(resolved.outcome, "applied", JSON.stringify(resolved));
      const served = await fixture.host.read(
        fixture.subject.repoId,
        "repo.tasks.runtimeContext.read",
        { taskId: fixture.subject.taskId },
        fixture.auth,
      );
      assert.ok(
        served.escalationContext?.includes("Keep the boundary."),
        JSON.stringify({ context: served.escalationContext }),
      );
      const after = await fixture.host.read(
        fixture.subject.repoId,
        "repo.task.dispatches",
        { taskIds: [fixture.subject.taskId] },
        fixture.auth,
      );
      assert.equal(after.dispatches.length, 1, "answering must not create an ownerless dispatch");
      const rulingPath = path.join(
        edgeRoot,
        "harness/tasks/task-fleet-fleet/artifacts/rulings",
        `${String(spawned.dispatchId)}.resolution.md`,
      );
      assert.equal(existsSync(rulingPath), false, "the center answer has not materialized on the edge filesystem");
      const fresh = await edgeHost.fleet.edgeRuntime(
        {
          ...edgeConfig,
          workspaceRoot: edgeRoot,
          method: "repo.agentRuntime.spawn",
          action: {
            runtimeInstanceId: runtimeDefinition.instanceId,
            cwd: { scope: "repo-root" },
            taskId: fixture.subject.taskId,
            dispatchKey: "immediately-after-owner-resolution",
            recovery: {
              dispatchId: String(spawned.dispatchId),
              executionId,
              expectedVersion: served.snapshot.revision,
            },
          },
        },
        localAuthFixture(),
      );
      assert.equal(fresh.outcome, "applied", JSON.stringify(fresh));
      assert.equal(served.snapshot.task?.status, "active", "answering unblocks the original execution");
      const recovery = fresh.recovery as { sourceDispatchId: string; executionId: string };
      assert.equal(recovery.sourceDispatchId, spawned.dispatchId);
      assert.equal(recovery.executionId, executionId);
      const recovered = await fixture.host.read(
        fixture.subject.repoId,
        "repo.task.dispatches",
        { taskIds: [fixture.subject.taskId] },
        fixture.auth,
      );
      assert.equal(recovered.dispatches.find((row) => row.dispatchId === fresh.dispatchId)?.executionId, executionId);
      const prompt = launchedPrompts.at(-1)!;
      assert.ok(prompt.includes(question));
      assert.ok(prompt.includes("Keep the boundary."));
      assert.ok(prompt.includes("Answered by:"));
      assert.ok(prompt.includes("Answered at:"));
      assert.equal(prompt.split("Owner answer to worker escalation").length - 1, 1);
    },
  );
};
