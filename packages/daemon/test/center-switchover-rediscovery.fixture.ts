import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createNetServer } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { writeDaemonRegistryRepo, readDaemonRegistry } from "@harness-anything/kernel/daemon-registry";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import {
  closeSqliteEventStoresUnder,
  fleetBaseBackupTrace,
  openSqliteEventStore,
  retireCenter,
} from "@harness-anything/storage";
import { createIdentitySession } from "../src/daemon-host/identity-session.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import {
  fleetEdgeConfigPath,
  readFleetEdgeConfig,
  writeFleetEdgeConfig,
} from "../src/daemon-host/client/fleet-edge-config.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import {
  discoverAndRepointFromKnownCentersInsideFence,
  requestFleetCenterRecovery,
} from "../src/daemon-host/fleet-edge-auto-repoint.ts";
import { listenFleetTls, type FleetTlsCenter } from "../src/daemon-host/fleet/center.ts";
import {
  activateRemoteSwitchoverClient,
  prepareCenterSwitchoverCandidate,
  signSwitchoverCededProof,
} from "../src/daemon-host/fleet/center-switchover-transport.ts";
import {
  runFleetReplicaSync,
  waitForFleetReplicaReady,
  waitForFleetReplicaRevision,
} from "../src/daemon-host/fleet/replica-sync.ts";
import { daemonOidcCenterSelections } from "../src/daemon-host/authorization-provider.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";
import { fleetHostWriterOptions, fleetNodeOwners } from "./fleet-store.fixture.ts";
import { identitySessionStore } from "./keycloak.fixtures.ts";
import { registerBootstrappedDaemonRepo } from "./repo-settings.fixture.ts";

const repoId = "lease-repo";

function createSelfSignedCert(dir: string, dnsName = "localhost") {
  mkdirSync(dir, { recursive: true });
  const keyPath = path.join(dir, "tls.key"),
    certPath = path.join(dir, "tls.crt");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-subj",
      `/CN=${dnsName}`,
      "-days",
      "1",
      "-addext",
      `subjectAltName=DNS:${dnsName},IP:127.0.0.1`,
    ],
    { stdio: "ignore" },
  );
  const key = readFileSync(keyPath),
    cert = readFileSync(certPath),
    x509 = new X509Certificate(cert),
    spkiSha256 = createHash("sha256")
      .update(x509.publicKey.export({ type: "spki", format: "der" }))
      .digest("hex");
  return { keyPath, certPath, key, cert, spkiSha256 };
}

async function reserveEphemeralPort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function readRepoRevision(repoRoot: string): number {
  const store = openSqliteEventStore({ rootInput: repoRoot, repoId, readOnly: true });
  try {
    return store.revision();
  } finally {
    store.close();
  }
}

async function listenFleetLoginProxy(
  t: import("node:test").TestContext,
  input: {
    readonly key: Buffer;
    readonly cert: Buffer;
    readonly keycloak: { readonly fetch: typeof fetch };
  },
): Promise<{
  readonly url: string;
  readonly certificate: string;
}> {
  const certificate = input.cert.toString("utf8");
  const loginServer = createHttpsServer({ key: input.key, cert: input.cert }, (request, response) => {
    void (async () => {
      let raw = "";
      for await (const chunk of request) raw += String(chunk);
      const url = new URL(request.url ?? "/", "https://localhost"),
        answer = await input.keycloak.fetch(`https://fixture-keycloak.invalid${url.pathname}${url.search}`, {
          method: request.method,
          headers: request.headers as Record<string, string>,
          ...(raw === "" ? {} : { body: new URLSearchParams(raw) }),
        });
      response.statusCode = answer.status;
      response.setHeader("content-type", "application/json");
      response.end(Buffer.from(await answer.arrayBuffer()));
    })().catch(() => {
      response.statusCode = 500;
      response.end("{}");
    });
  });
  loginServer.listen(0, "127.0.0.1");
  await once(loginServer, "listening");
  const address = loginServer.address();
  assert.ok(address && typeof address !== "string");
  t.after(
    () =>
      new Promise<void>((resolve) => {
        loginServer.closeAllConnections();
        loginServer.close(() => resolve());
      }),
  );
  return { url: `https://localhost:${address.port}`, certificate };
}

async function setupCenterAndEdgeHarness(t: import("node:test").TestContext) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-center-rediscovery-"))),
    centerRepo = path.join(root, "center-repo"),
    centerUser = path.join(root, "center-user"),
    edgeRoot = path.join(root, "edge-repo"),
    edgeUser = path.join(root, "edge-user"),
    viewRoot = path.join(root, "edge-view"),
    certA = createSelfSignedCert(path.join(root, "tls-a"), "localhost"),
    certB = createSelfSignedCert(path.join(root, "tls-b"), "localhost"),
    certRogue = createSelfSignedCert(path.join(root, "tls-rogue"), "localhost");

  mkdirSync(path.join(centerRepo, "harness"), { recursive: true });
  execFileSync("git", ["-C", centerRepo, "init", "-q"]);
  execFileSync("git", ["-C", centerRepo, "config", "user.name", "Rediscovery Test"]);
  execFileSync("git", ["-C", centerRepo, "config", "user.email", "rediscovery@example.invalid"]);
  execFileSync("git", ["-C", centerRepo, "commit", "--allow-empty", "-qm", "base"]);
  writeFileSync(
    path.join(centerRepo, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: lease\nsettings: {}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  execFileSync("git", ["-C", centerRepo, "add", "harness"]);
  execFileSync("git", ["-C", centerRepo, "commit", "-qm", "harness"]);

  mkdirSync(path.join(edgeRoot, "harness"), { recursive: true });
  writeFileSync(
    path.join(edgeRoot, "harness/harness.yaml"),
    readFileSync(path.join(centerRepo, "harness/harness.yaml")),
  );
  execFileSync("git", ["-C", edgeRoot, "init", "-q"]);
  execFileSync("git", ["-C", edgeRoot, "config", "user.name", "Edge Test"]);
  execFileSync("git", ["-C", edgeRoot, "config", "user.email", "edge@example.invalid"]);
  execFileSync("git", ["-C", edgeRoot, "add", "harness"]);
  execFileSync("git", ["-C", edgeRoot, "commit", "-qm", "edge base"]);

  await registerBootstrappedDaemonRepo({
    canonicalRoot: centerRepo,
    repoId,
    userRoot: centerUser,
    createConvenienceLinks: false,
  });
  await registerBootstrappedDaemonRepo({
    canonicalRoot: edgeRoot,
    repoId,
    userRoot: edgeUser,
    createConvenienceLinks: false,
  });
  writeDaemonRegistryRepo({
    canonicalRoot: edgeRoot,
    repoId,
    mode: "remote-edge",
    userRoot: edgeUser,
    createConvenienceLinks: false,
  });

  const owners = await fleetNodeOwners({
    repoIds: [repoId],
    userRoot: centerUser,
    owners: { "edge-node": "person-one" },
    localPersonId: "person-one",
  });
  const loginProxy = await listenFleetLoginProxy(t, {
      key: certA.key,
      cert: certA.cert,
      keycloak: owners.keycloak,
    }),
    authority = {
      url: loginProxy.url,
      realm: "harness",
      clientId: "harness-node-edge-node",
      certificate: loginProxy.certificate,
    },
    issuerDoc = (await (
      await owners.keycloak.fetch(`${authority.url}/realms/harness/.well-known/openid-configuration`)
    ).json()) as { readonly issuer: string },
    issuer = String(issuerDoc.issuer);
  owners.signIn(edgeUser, "edge-node", edgeRoot);
  daemonOidcCenterSelections(edgeUser).write(edgeRoot, { issuer, authority });
  identitySessionStore(edgeUser, issuer, "harness").write(
    JSON.stringify({
      schema: "harness-oidc-session/v3",
      issuer,
      loginTarget: edgeRoot,
      authority,
      accessToken: "device-token-edge-node",
      refreshToken: "refresh-edge-node",
      subject: "person-one",
      personId: "person-one",
      expiresAt: Date.now() + 3_600_000,
      sessionExpiresAt: Date.now() + 21_600_000,
      roles: [],
    }),
  );
  owners.bind(centerUser);

  const caCopyPath = path.join(root, "edge-ca-a.pem");
  writeFileSync(caCopyPath, certA.cert);

  return {
    root,
    centerRepo,
    centerUser,
    edgeRoot,
    edgeUser,
    viewRoot,
    certA,
    certB,
    certRogue,
    owners,
    loginProxy,
    authority,
    caCopyPath,
  };
}

export async function runCenterSwitchoverRediscoveryPositiveTest(t: TestContext): Promise<void> {
  const h = await setupCenterAndEdgeHarness(t);
  let hostA: Awaited<ReturnType<typeof openDaemonHost>> | null = null,
    centerA: FleetTlsCenter | null = null,
    hostB: Awaited<ReturnType<typeof openDaemonHost>> | null = null,
    centerB: FleetTlsCenter | null = null,
    edgeHost: Awaited<ReturnType<typeof openDaemonHost>> | null = null;
  const basebackupRepos: string[] = [],
    onBasebackup = (span: { readonly repoId: string | null }) => {
      if (span.repoId) basebackupRepos.push(span.repoId);
    };
  fleetBaseBackupTrace.start.subscribe(onBasebackup);

  t.after(async () => {
    fleetBaseBackupTrace.start.unsubscribe(onBasebackup);
    const steps: (() => unknown)[] = [
      () => edgeHost?.close(),
      () => centerB?.close(),
      () => hostB?.close(),
      () => centerA?.close(),
      () => hostA?.close(),
      () => h.owners.close(),
      () => closeSqliteEventStoresUnder(h.root),
      () => removeTempRepository(h.root),
    ];
    let firstError: unknown;
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) throw firstError;
  });

  const startCenterOn = async (
    host: Awaited<ReturnType<typeof openDaemonHost>>,
    tls: ReturnType<typeof createSelfSignedCert>,
    port = 0,
    relocationRoot?: string,
  ) =>
    listenFleetTls({
      host,
      stateRoot: path.join(h.centerUser, "fleet"),
      ...fleetHostWriterOptions(h.centerUser, [repoId]),
      ...(relocationRoot ? { relocationRoot } : {}),
      key: tls.key,
      cert: tls.cert,
      port,
      bind: "127.0.0.1",
      replicaDiskQuotaBytes: 64 * 1024 * 1024,
      replicationSnapshotWarmEnabled: false,
      authenticate: (id, credential) => credential === `secret-${id}`,
      nodeOwner: h.owners.nodeOwner,
      verifyHuman: h.owners.verifyHuman,
      authenticateExecutionPrincipal: h.owners.authenticateExecutionPrincipal,
      verifyReplica: (replicaAuth) =>
        createIdentitySession(h.centerUser, { fetch: h.owners.keycloak.fetch }).bindReplica!(replicaAuth),
      loginAuthority: () => h.authority,
    });

  // Reserve portB in advance as a pre-registered standby candidate.
  const reservedPortB = await reserveEphemeralPort();
  prepareCenterSwitchoverCandidate(h.centerUser, {
    repoId,
    nodeId: "standby-b",
    targetExternalUrl: `https://127.0.0.1:${String(reservedPortB)}`,
    targetLoginUrl: h.loginProxy.url,
    targetSpkiSha256: h.certB.spkiSha256,
    targetServername: "localhost",
  });

  hostA = await openDaemonHost({
    daemonId: "center-a",
    userRoot: h.centerUser,
    oidc: createIdentitySession(h.centerUser, { fetch: h.owners.keycloak.fetch }),
  });
  await hostA.attachmentsSettled();
  const epochA = fleetHostWriterOptions(h.centerUser, [repoId]).writerEpochLease(repoId).epoch;
  centerA = await startCenterOn(hostA, h.certA, 0, h.centerUser);

  const initRun = await hostA.run(
    repoId,
    { kind: "task-create", taskId: "task-initial-a", title: "Initial on A" },
    auth,
  );
  assert.equal(initRun.outcome, "applied", JSON.stringify(initRun));
  const rev1 = readRepoRevision(h.centerRepo);

  const build = daemonBuildStamp();
  const edgeLifecycle: unknown[] = [];
  edgeHost = await openDaemonHost({
    daemonId: "edge-rediscovery",
    userRoot: h.edgeUser,
    recordLifecycle: (entry) => edgeLifecycle.push(entry),
    oidc: createIdentitySession(h.edgeUser, {
      fetch: h.owners.keycloak.fetch,
      loginAuthority: () => Promise.resolve(h.authority),
    }),
  });
  await edgeHost.attachmentsSettled();
  const edgeRpc = createJsonRpcProtocolServer({
    host: edgeHost,
    build,
    authContext: { ...auth },
    sessionPrincipal: (method, params) => edgeHost!.sessionPrincipal(auth, method, params),
    emit: async () => undefined,
  });
  const helloReply = await edgeRpc.handle({
    jsonrpc: "2.0",
    id: 0,
    method: "protocol.hello",
    params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: build.commit },
  });
  assert.ok(helloReply && !Array.isArray(helloReply) && "result" in helloReply, JSON.stringify(helloReply));

  // Sync WITHOUT manually passing trustAnchors (simulating real `ha edge join` / `edge sync`).
  const syncReply = await edgeRpc.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "daemon.fleet.edge.sync",
    params: {
      payload: {
        host: "127.0.0.1",
        port: centerA.port,
        caPath: h.caCopyPath,
        servername: "localhost",
        spkiSha256: h.certA.spkiSha256,
        nodeId: "edge-node",
        credential: "secret-edge-node",
        repoId,
        viewRoot: h.viewRoot,
        quotaBytes: 64 * 1024 * 1024,
        workspaceRoot: h.edgeRoot,
        timeoutMs: 30_000,
      },
    },
  });
  assert.ok(syncReply && !Array.isArray(syncReply) && "result" in syncReply, JSON.stringify(syncReply));
  assert.equal((syncReply.result as Record<string, unknown>).ok, true, JSON.stringify(syncReply.result));

  await waitForFleetReplicaReady({ viewRoot: h.viewRoot, repoId, nodeId: "edge-node" }, AbortSignal.timeout(20_000));
  await waitForFleetReplicaRevision(
    { viewRoot: h.viewRoot, repoId, nodeId: "edge-node" },
    rev1,
    AbortSignal.timeout(20_000),
  );

  const viewDir = path.join(h.viewRoot, "repos", repoId, "views", "edge-node"),
    genBefore = readReplicaGeneration(viewDir)!.id,
    edgeCfgAfterSync = readFleetEdgeConfig(h.edgeUser, repoId)!;
  assert.ok(edgeCfgAfterSync.knownCenters?.some((c) => c.spkiSha256 === h.certB.spkiSha256));
  assert.ok(edgeCfgAfterSync.trustAnchors?.spkiSha256?.includes(h.certB.spkiSha256));
  basebackupRepos.length = 0;

  // Step 1: Close old Center A completely (offline -> TCP ECONNREFUSED, zero CENTER_MOVED returned!)
  // and activate Center B on reservedPortB at epochB > epochA.
  await centerA.close();
  centerA = null;
  await hostA.close();
  hostA = null;

  hostB = await openDaemonHost({
    daemonId: "center-b",
    userRoot: h.centerUser,
    oidc: createIdentitySession(h.centerUser, { fetch: h.owners.keycloak.fetch }),
  });
  await hostB.attachmentsSettled();
  const epochB = fleetHostWriterOptions(h.centerUser, [repoId]).writerEpochLease(repoId).epoch;
  assert.ok(epochB > epochA);
  const afterOfflineRun = await hostB.run(
    repoId,
    { kind: "task-create", taskId: "task-after-offline", title: "After offline move" },
    auth,
  );
  assert.equal(afterOfflineRun.outcome, "applied", JSON.stringify(afterOfflineRun));
  const rev2 = readRepoRevision(h.centerRepo);
  centerB = await startCenterOn(hostB, h.certB, reservedPortB);

  // Triggering forwarded CLI/RPC write + read while A is unreachable auto-discovers B and succeeds transparently.
  const forwardedWrite = await edgeHost.run(
    repoId,
    { kind: "task-create", taskId: "task-forwarded-during-failover", title: "Forwarded during failover" },
    auth,
  );
  assert.equal(
    forwardedWrite.outcome,
    "applied",
    `${JSON.stringify(forwardedWrite)} edgeCfg=${JSON.stringify(readFleetEdgeConfig(h.edgeUser, repoId))} lifecycle=${JSON.stringify(edgeLifecycle)}`,
  );
  const revAfterForwardedWrite = readRepoRevision(h.centerRepo);
  const listAfterFailover = await edgeRpc.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "repo.tasks.list",
    params: { repo: { repoId }, payload: { limit: 20 } },
  });
  assert.ok(
    listAfterFailover && !Array.isArray(listAfterFailover) && "result" in listAfterFailover,
    JSON.stringify(listAfterFailover),
  );
  const listedText = JSON.stringify(listAfterFailover.result);
  assert.ok(listedText.includes("task-after-offline"), listedText);

  // Wait for resident replica stream to settle on B and verify ZERO basebackup & same generation!
  await waitForFleetReplicaRevision(
    { viewRoot: h.viewRoot, repoId, nodeId: "edge-node" },
    Math.max(rev2, revAfterForwardedWrite),
    AbortSignal.timeout(20_000),
  );
  assert.equal(readFleetEdgeConfig(h.edgeUser, repoId)?.port, reservedPortB);
  assert.equal(readFleetEdgeConfig(h.edgeUser, repoId)?.writerEpoch, epochB);
  assert.equal(readReplicaGeneration(viewDir)?.id, genBefore);
  assert.deepEqual(basebackupRepos, [], "Rediscovery failover must resume without basebackup");

  // Step 2: Live Center B -> Center A switchover with retired B returning CENTER_MOVED -> auto-reattach back!
  await centerB.close();
  centerB = null;
  await hostB.close();
  hostB = null;

  hostA = await openDaemonHost({
    daemonId: "center-a-rejoin",
    userRoot: h.centerUser,
    oidc: createIdentitySession(h.centerUser, { fetch: h.owners.keycloak.fetch }),
  });
  await hostA.attachmentsSettled();
  const epochC = fleetHostWriterOptions(h.centerUser, [repoId]).writerEpochLease(repoId).epoch;
  assert.ok(epochC > epochB);
  const afterMovedRun = await hostA.run(
    repoId,
    { kind: "task-create", taskId: "task-after-moved", title: "After CENTER_MOVED" },
    auth,
  );
  assert.equal(afterMovedRun.outcome, "applied", JSON.stringify(afterMovedRun));
  const rev3 = readRepoRevision(h.centerRepo);
  centerA = await startCenterOn(hostA, h.certA, 0);

  // Update Edge's knownCenters with Center A's new port + retire B's old port to emit CENTER_MOVED -> new Center A.
  const cfgBeforeMoved = readFleetEdgeConfig(h.edgeUser, repoId)!;
  writeFleetEdgeConfig(h.edgeUser, repoId, {
    ...cfgBeforeMoved,
    knownCenters: [
      ...(cfgBeforeMoved.knownCenters ?? []),
      {
        nodeId: "center-a",
        externalUrl: `https://127.0.0.1:${String(centerA.port)}`,
        spkiSha256: h.certA.spkiSha256,
        servername: "localhost",
      },
    ],
    trustAnchors: {
      spkiSha256: [...new Set([...(cfgBeforeMoved.trustAnchors?.spkiSha256 ?? []), h.certA.spkiSha256])],
    },
  });
  const retiredRootB = path.join(h.root, "retired-b");
  mkdirSync(retiredRootB, { recursive: true });
  retireCenter({
    userRoot: retiredRootB,
    repoId,
    oldEpoch: epochB,
    finalRevision: Math.max(rev2, revAfterForwardedWrite),
    tipHash: `sha256:${"0".repeat(64)}`,
    newExternalUrl: `https://127.0.0.1:${String(centerA.port)}`,
    newLoginUrl: h.loginProxy.url,
    spkiSha256: `sha256:${h.certA.spkiSha256}`,
  });
  centerB = await startCenterOn(hostA, h.certB, reservedPortB, retiredRootB);

  // Trigger forwarded CENTER_MOVED recovery concurrently with an active revision waiter:
  // withReplicaSyncFence must hand off the live stream before aborting it so waiters stay alive.
  const movedWaiter = waitForFleetReplicaRevision(
    { viewRoot: h.viewRoot, repoId, nodeId: "edge-node" },
    rev3,
    AbortSignal.timeout(20_000),
  );
  const forwardedDuringMoved = await edgeHost.run(
    repoId,
    { kind: "task-create", taskId: "task-forwarded-during-moved", title: "Forwarded during CENTER_MOVED" },
    auth,
  );
  assert.equal(
    forwardedDuringMoved.outcome,
    "applied",
    `${JSON.stringify(forwardedDuringMoved)} edgeCfg=${JSON.stringify(readFleetEdgeConfig(h.edgeUser, repoId))} lifecycle=${JSON.stringify(edgeLifecycle)}`,
  );
  await movedWaiter;
  const revAfterMovedWrite = readRepoRevision(h.centerRepo);
  await waitForFleetReplicaRevision(
    { viewRoot: h.viewRoot, repoId, nodeId: "edge-node" },
    revAfterMovedWrite,
    AbortSignal.timeout(20_000),
  );
  assert.equal(readFleetEdgeConfig(h.edgeUser, repoId)?.port, centerA.port);
  assert.equal(readFleetEdgeConfig(h.edgeUser, repoId)?.writerEpoch, epochC);
  assert.equal(readReplicaGeneration(viewDir)?.id, genBefore);
  assert.deepEqual(basebackupRepos, [], "CENTER_MOVED reattach must resume without basebackup");
}

export async function runCenterSwitchoverRediscoveryNegativeTest(t: TestContext): Promise<void> {
  const h = await setupCenterAndEdgeHarness(t);
  let host: Awaited<ReturnType<typeof openDaemonHost>> | null = null,
    center: FleetTlsCenter | null = null;
  t.after(async () => {
    const steps: (() => unknown)[] = [
      () => center?.close(),
      () => host?.close(),
      () => h.owners.close(),
      () => closeSqliteEventStoresUnder(h.root),
      () => removeTempRepository(h.root),
    ];
    let firstError: unknown;
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) throw firstError;
  });

  host = await openDaemonHost({
    daemonId: "center-neg",
    userRoot: h.centerUser,
    oidc: createIdentitySession(h.centerUser, { fetch: h.owners.keycloak.fetch }),
  });
  await host.attachmentsSettled();
  const currentEpoch = fleetHostWriterOptions(h.centerUser, [repoId]).writerEpochLease(repoId).epoch;
  center = await listenFleetTls({
    host,
    stateRoot: path.join(h.centerUser, "fleet"),
    ...fleetHostWriterOptions(h.centerUser, [repoId]),
    key: h.certB.key,
    cert: h.certB.cert,
    port: 0,
    bind: "127.0.0.1",
    replicaDiskQuotaBytes: 64 * 1024 * 1024,
    authenticate: (_id, credential) => credential === "secret-edge-node",
    nodeOwner: h.owners.nodeOwner,
    verifyHuman: h.owners.verifyHuman,
    authenticateExecutionPrincipal: h.owners.authenticateExecutionPrincipal,
    verifyReplica: (replicaAuth) =>
      createIdentitySession(h.centerUser, { fetch: h.owners.keycloak.fetch }).bindReplica!(replicaAuth),
    loginAuthority: () => h.authority,
  });

  // Seed initial replica on edge view so resumePosition exists
  const initAbort = new AbortController();
  const syncTask = runFleetReplicaSync({
    hostname: "127.0.0.1",
    port: center.port,
    ca: h.certB.cert,
    servername: "localhost",
    nodeId: "edge-node",
    credential: "secret-edge-node",
    repoId,
    viewRoot: h.viewRoot,
    diskQuotaBytes: 64 * 1024 * 1024,
    readAccessToken: h.owners.readAccessToken("edge-node"),
    signal: initAbort.signal,
  });
  assert.equal(await waitForFleetReplicaReady({ viewRoot: h.viewRoot, repoId, nodeId: "edge-node" }), true);
  initAbort.abort();
  await syncTask;

  const cfgPath = fleetEdgeConfigPath(h.edgeUser, repoId);
  // Negative 1: Candidate SPKI NOT in trustAnchors -> refused, config unchanged.
  writeFleetEdgeConfig(h.edgeUser, repoId, {
    repoId,
    host: "127.0.0.1",
    port: 1,
    caPath: h.caCopyPath,
    servername: "localhost",
    spkiSha256: h.certA.spkiSha256,
    trustAnchors: { spkiSha256: [h.certRogue.spkiSha256] },
    knownCenters: [
      {
        nodeId: "untrusted-b",
        externalUrl: `https://127.0.0.1:${String(center.port)}`,
        spkiSha256: h.certB.spkiSha256,
        servername: "localhost",
      },
    ],
    nodeId: "edge-node",
    credential: "secret-edge-node",
    writerEpoch: currentEpoch - 1,
    viewRoot: h.viewRoot,
    quotaBytes: 64 * 1024 * 1024,
  });
  const rawUntrustedBefore = readFileSync(cfgPath, "utf8");
  const untrustedOutcome = await discoverAndRepointFromKnownCentersInsideFence({
    userRoot: h.edgeUser,
    workspaceRoot: h.edgeRoot,
    repoId,
    readAccessToken: h.owners.readAccessToken("edge-node"),
  });
  assert.equal(untrustedOutcome.repointed, false);
  assert.equal(readFileSync(cfgPath, "utf8"), rawUntrustedBefore);

  // Negative 2: Stale writerEpoch (candidate epoch <= edge writerEpoch) -> refused, config unchanged.
  writeFleetEdgeConfig(h.edgeUser, repoId, {
    repoId,
    host: "127.0.0.1",
    port: 1,
    caPath: h.caCopyPath,
    servername: "localhost",
    spkiSha256: h.certA.spkiSha256,
    trustAnchors: { spkiSha256: [h.certB.spkiSha256] },
    knownCenters: [
      {
        nodeId: "stale-b",
        externalUrl: `https://127.0.0.1:${String(center.port)}`,
        spkiSha256: h.certB.spkiSha256,
        servername: "localhost",
      },
    ],
    nodeId: "edge-node",
    credential: "secret-edge-node",
    writerEpoch: currentEpoch,
    viewRoot: h.viewRoot,
    quotaBytes: 64 * 1024 * 1024,
  });
  const rawStaleBefore = readFileSync(cfgPath, "utf8");
  const staleOutcome = await discoverAndRepointFromKnownCentersInsideFence({
    userRoot: h.edgeUser,
    workspaceRoot: h.edgeRoot,
    repoId,
    readAccessToken: h.owners.readAccessToken("edge-node"),
  });
  assert.equal(staleOutcome.repointed, false);
  assert.equal(readFileSync(cfgPath, "utf8"), rawStaleBefore);

  // Negative 3: Divergent replica history -> refuses silent basebackup (`replication_resume_unavailable`).
  const viewDir = path.join(h.viewRoot, "repos", repoId, "views", "edge-node"),
    currentJsonPath = path.join(viewDir, "current.json"),
    origCurrent = readFileSync(currentJsonPath, "utf8"),
    parsedCurrent = JSON.parse(origCurrent) as { metadata: { position: { history: string } } };
  writeFileSync(
    currentJsonPath,
    JSON.stringify({
      ...parsedCurrent,
      metadata: {
        ...parsedCurrent.metadata,
        position: { ...parsedCurrent.metadata.position, history: "f".repeat(32) },
      },
    }),
  );
  writeFleetEdgeConfig(h.edgeUser, repoId, {
    repoId,
    host: "127.0.0.1",
    port: 1,
    caPath: h.caCopyPath,
    servername: "localhost",
    spkiSha256: h.certA.spkiSha256,
    trustAnchors: { spkiSha256: [h.certB.spkiSha256] },
    knownCenters: [
      {
        nodeId: "fork-b",
        externalUrl: `https://127.0.0.1:${String(center.port)}`,
        spkiSha256: h.certB.spkiSha256,
        servername: "localhost",
      },
    ],
    nodeId: "edge-node",
    credential: "secret-edge-node",
    writerEpoch: Math.max(0, currentEpoch - 1),
    viewRoot: h.viewRoot,
    quotaBytes: 64 * 1024 * 1024,
  });
  const rawDivergentBefore = readFileSync(cfgPath, "utf8");
  await assert.rejects(
    discoverAndRepointFromKnownCentersInsideFence({
      userRoot: h.edgeUser,
      workspaceRoot: h.edgeRoot,
      repoId,
      readAccessToken: h.owners.readAccessToken("edge-node"),
    }),
    { code: "replication_resume_unavailable" },
  );
  assert.equal(readFileSync(cfgPath, "utf8"), rawDivergentBefore);
  writeFileSync(currentJsonPath, origCurrent);
  assert.equal(existsSync(cfgPath), true);
}

/**
 * Regression gate: explicit switchover activation (`fleet.switchover.activate/v1`) MUST preempt
 * an in-flight background `autoRepointCoordinator` holding `withReplicaSyncFence(repoId)` instead
 * of failing with `repoint_in_progress`, while manual syncs still observe `repoint_in_progress`.
 */
export async function runCenterSwitchoverAutoRepointPreemptionTest(t: TestContext): Promise<void> {
  const h = await setupCenterAndEdgeHarness(t);
  let hostA: Awaited<ReturnType<typeof openDaemonHost>> | null = null,
    centerA: FleetTlsCenter | null = null,
    edgeHost: Awaited<ReturnType<typeof openDaemonHost>> | null = null;
  const openStalledSockets = new Set<import("node:net").Socket>();
  let resolveProbeEntered!: () => void;
  const probeEntered = new Promise<void>((resolve) => {
    resolveProbeEntered = resolve;
  });
  const stalledProbeServer = createTlsServer({ key: h.certB.key, cert: h.certB.cert }, (socket) => {
    openStalledSockets.add(socket);
    socket.on("close", () => openStalledSockets.delete(socket));
    // Wait for `fleet.session.hello/v1` from `repointFleetEdgeMirrorFenced` so we know
    // `autoRepointCoordinator` is actively stalled inside `withReplicaSyncFence(repoId)`.
    socket.once("data", () => resolveProbeEntered());
  });

  t.after(async () => {
    for (const socket of openStalledSockets) socket.destroy();
    await new Promise<void>((resolve) => stalledProbeServer.close(() => resolve()));
    const steps: (() => unknown)[] = [
      () => edgeHost?.close(),
      () => centerA?.close(),
      () => hostA?.close(),
      () => h.owners.close(),
      () => closeSqliteEventStoresUnder(h.root),
      () => removeTempRepository(h.root),
    ];
    let firstError: unknown;
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) throw firstError;
  });

  await new Promise<void>((resolve) => stalledProbeServer.listen(0, "127.0.0.1", () => resolve()));
  const stalledAddr = stalledProbeServer.address();
  assert.ok(stalledAddr && typeof stalledAddr !== "string");

  hostA = await openDaemonHost({
    daemonId: "center-a-preempt",
    userRoot: h.centerUser,
    oidc: createIdentitySession(h.centerUser, { fetch: h.owners.keycloak.fetch }),
  });
  await hostA.attachmentsSettled();
  const epochA = fleetHostWriterOptions(h.centerUser, [repoId]).writerEpochLease(repoId).epoch;
  assert.equal(
    (await hostA.run(repoId, { kind: "task-create", taskId: "task-preempt-1", title: "Preempt seed" }, auth)).outcome,
    "applied",
  );
  const storeA = openSqliteEventStore({ rootInput: h.centerRepo, repoId, readOnly: true });
  const frozenCut = (() => {
    try {
      const pos = storeA.replicationPosition(),
        rev = storeA.revision();
      return {
        repoId,
        finalRevision: rev,
        tipHash: canonicalLedgerCut(repoId, storeA.eventIdentityAtRevision(rev)).headDigest,
        history: pos.history,
        sequence: pos.sequence,
      };
    } finally {
      storeA.close();
    }
  })();

  centerA = await listenFleetTls({
    host: hostA,
    stateRoot: path.join(h.centerUser, "fleet"),
    ...fleetHostWriterOptions(h.centerUser, [repoId]),
    key: h.certA.key,
    cert: h.certA.cert,
    port: 0,
    bind: "127.0.0.1",
    replicaDiskQuotaBytes: 64 * 1024 * 1024,
    authenticate: (id, credential) => credential === `secret-${id}`,
    nodeOwner: h.owners.nodeOwner,
    verifyHuman: h.owners.verifyHuman,
    authenticateExecutionPrincipal: h.owners.authenticateExecutionPrincipal,
    verifyReplica: (replicaAuth) =>
      createIdentitySession(h.centerUser, { fetch: h.owners.keycloak.fetch }).bindReplica!(replicaAuth),
    loginAuthority: () => h.authority,
  });

  const build = daemonBuildStamp();
  const edgeLifecycle: Array<{ readonly event?: string; readonly code?: string }> = [];
  edgeHost = await openDaemonHost({
    daemonId: "edge-preempt",
    userRoot: h.edgeUser,
    recordLifecycle: (entry) => edgeLifecycle.push(entry as { readonly event?: string; readonly code?: string }),
    oidc: createIdentitySession(h.edgeUser, {
      fetch: h.owners.keycloak.fetch,
      loginAuthority: () => Promise.resolve(h.authority),
    }),
  });
  await edgeHost.attachmentsSettled();

  const edgeRpc = createJsonRpcProtocolServer({
    host: edgeHost,
    build,
    authContext: { ...auth },
    sessionPrincipal: (method, params) => edgeHost!.sessionPrincipal(auth, method, params),
    emit: async () => undefined,
  });
  const helloReply = await edgeRpc.handle({
    jsonrpc: "2.0",
    id: 0,
    method: "protocol.hello",
    params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: build.commit },
  });
  assert.ok(helloReply && !Array.isArray(helloReply) && "result" in helloReply);

  const syncPayload = {
    host: "127.0.0.1",
    port: centerA.port,
    caPath: h.caCopyPath,
    servername: "localhost",
    spkiSha256: h.certA.spkiSha256,
    nodeId: "edge-node",
    credential: "secret-edge-node",
    repoId,
    viewRoot: h.viewRoot,
    quotaBytes: 64 * 1024 * 1024,
    workspaceRoot: h.edgeRoot,
    timeoutMs: 30_000,
  };
  const syncReply = await edgeRpc.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "daemon.fleet.edge.sync",
    params: { payload: syncPayload },
  });
  assert.ok(syncReply && !Array.isArray(syncReply) && "result" in syncReply);
  assert.equal((syncReply.result as Record<string, unknown>).ok, true);
  await waitForFleetReplicaReady({ viewRoot: h.viewRoot, repoId, nodeId: "edge-node" }, AbortSignal.timeout(20_000));
  await waitForFleetReplicaRevision(
    { viewRoot: h.viewRoot, repoId, nodeId: "edge-node" },
    frozenCut.finalRevision,
    AbortSignal.timeout(20_000),
  );

  // Start Edge's standby Fleet TLS listener and trust certB for background auto-repoint.
  const startEdgeCenter = await edgeHost.fleet.startCenter(
    {
      port: 0,
      bind: "127.0.0.1",
      keyPath: path.join(h.root, "tls-b", "tls.key"),
      certPath: path.join(h.root, "tls-b", "tls.crt"),
      repoId,
      quotaBytes: 64 * 1024 * 1024,
    },
    auth,
  );
  assert.equal(startEdgeCenter.ok, true, JSON.stringify(startEdgeCenter));
  const edgeCenterPort = Number(startEdgeCenter.port);
  assert.ok(edgeCenterPort > 0);

  const edgeCfg = readFleetEdgeConfig(h.edgeUser, repoId)!;
  writeFleetEdgeConfig(h.edgeUser, repoId, {
    ...edgeCfg,
    trustAnchors: {
      spkiSha256: [...new Set([...(edgeCfg.trustAnchors?.spkiSha256 ?? []), h.certB.spkiSha256])],
    },
  });

  // Trigger background auto-repoint and block deterministically inside withReplicaSyncFence at stalledProbeServer.
  const bgRepointPromise = requestFleetCenterRecovery(h.edgeUser, {
    kind: "center-moved",
    repoId,
    centerMoved: {
      newExternalUrl: `https://127.0.0.1:${String(stalledAddr.port)}`,
      newLoginUrl: h.loginProxy.url,
      newEpoch: epochA + 1,
      spkiSha256: `sha256:${h.certB.spkiSha256}`,
    },
  });
  await probeEntered;

  // Negative control: while background auto-repoint holds the fence, manual sync still fails with repoint_in_progress.
  const concurrentSync = await edgeRpc.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "daemon.fleet.edge.sync",
    params: { payload: syncPayload },
  });
  assert.ok(
    concurrentSync && !Array.isArray(concurrentSync) && "result" in concurrentSync,
    JSON.stringify(concurrentSync),
  );
  const syncResult = concurrentSync.result as {
    readonly ok?: boolean;
    readonly outcome?: string;
    readonly code?: string;
  };
  assert.equal(syncResult.ok, false, JSON.stringify(concurrentSync));
  assert.equal(syncResult.outcome, "op_rejected", JSON.stringify(concurrentSync));
  assert.equal(syncResult.code, "repoint_in_progress", JSON.stringify(concurrentSync));

  // Positive control: explicit switchover activation MUST preempt background auto-repoint and succeed!
  h.owners.keycloak.node("center-a", "person-one", "secret-center-a");
  h.owners.keycloak.interactiveSession("person-one", "center-a", h.owners.url, "device-token-center-a");
  const cededProof = signSwitchoverCededProof({
    repoId,
    switchoverId: "sw_preempt_auto_repoint",
    sourceNodeId: "center-a",
    targetNodeId: "edge-node",
    oldEpoch: epochA,
    cededEpoch: epochA + 1,
    finalRevision: frozenCut.finalRevision,
    tipHash: frozenCut.tipHash,
    fencedAt: new Date().toISOString(),
    sourceKeyPem: h.certA.key.toString("utf8"),
    sourceCertificatePem: h.certA.cert.toString("utf8"),
  });
  const lifecycleCountBeforeActivate = edgeLifecycle.length;
  const activated = await activateRemoteSwitchoverClient(
    {
      hostname: "127.0.0.1",
      port: edgeCenterPort,
      ca: h.certB.cert,
      servername: "localhost",
      spkiSha256: h.certB.spkiSha256,
      nodeId: "center-a",
      credential: "secret-center-a",
      readAccessToken: h.owners.readAccessToken("center-a"),
      timeoutMs: 30_000,
    },
    {
      repoId,
      switchoverId: "sw_preempt_auto_repoint",
      expectedTargetNodeId: "edge-node",
      expectedOldEpoch: epochA,
      newEpoch: epochA + 1,
      frozenCut,
      sourceReplicationLogWindow: [],
      retentionWindowCommits: 1024,
      cededProof,
      callerNodeId: "center-a",
      targetExternalUrl: `https://127.0.0.1:${String(edgeCenterPort)}`,
      targetLoginUrl: h.owners.url,
    },
  );
  assert.equal(activated.activation.newEpoch, epochA + 1);
  assert.equal(await bgRepointPromise, false);
  assert.equal(readDaemonRegistry({ userRoot: h.edgeUser }).repos.find((r) => r.repoId === repoId)?.mode, "local");
  assert.equal(readFleetEdgeConfig(h.edgeUser, repoId), null);
  assert.equal(
    edgeLifecycle.slice(lifecycleCountBeforeActivate).some((entry) => entry.event === "replica_sync_failed"),
    false,
    JSON.stringify(edgeLifecycle.slice(lifecycleCountBeforeActivate)),
  );
  const afterPreemptRun = await edgeHost.run(
    repoId,
    { kind: "task-create", taskId: "task-after-preempt", title: "Writable" },
    auth,
  );
  assert.equal(afterPreemptRun.outcome, "applied", JSON.stringify(afterPreemptRun));
}
