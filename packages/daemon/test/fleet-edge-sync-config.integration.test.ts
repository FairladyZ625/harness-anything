// harness-test-tier: integration
// `ha daemon fleet edge sync` on a fresh edge: the admitted connection becomes the node's
// fleet-edge.json and the resident replica stream starts on it; a sync with a changed connection
// rewrites the file and restarts the stream on the new settings.
import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { execFileSync, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import path from "node:path";
import { connect, createSecureContext, createServer as createTlsServer } from "node:tls";
import test, { type TestContext } from "node:test";
import { KeycloakPolicyAdapter } from "@harness-anything/authorization/keycloak";
import { consumeKnownError } from "@harness-anything/kernel";
import { fleetBaseBackupTrace } from "@harness-anything/storage";
import { AccessAdminService } from "../src/daemon-host/access-admin-service.ts";
import {
  createIdentitySession as createProviderIdentitySession,
  daemonOidcCenterSelections,
} from "../src/daemon-host/authorization-provider.ts";
import {
  fleetEdgeCaPath,
  fleetEdgeConfigPath,
  readFleetEdgeConfig,
  writeFleetEdgeConfig,
} from "../src/daemon-host/client/fleet-edge-config.ts";
import { identityNodeRegistry, syncFleetEdgeMirror } from "../src/daemon-host/fleet-center-admission.ts";
import { readFleetCenterConfig, saveFleetCenterConfig } from "../src/daemon-host/fleet-center-config.ts";
import { runFleetEdgeTask } from "../src/daemon-host/fleet-edge-task.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { FleetFault } from "../src/daemon-host/fleet/center-types.ts";
import { createEdgeJoinStore, decodeEdgeJoinLink, encodeEdgeJoinLink } from "../src/daemon-host/fleet/edge-join.ts";
import { joinFleetEdge } from "../src/daemon-host/fleet/edge-join-client.ts";
import { resolveRuntimeLocation, runtimeForwardingContext } from "../src/daemon-host/fleet/forwarding-port.ts";
import {
  openPeer,
  probeFleetEdgeCenterAddress,
  readFleetOperationalClient,
  readFleetRepositoryMetadataClient,
  requestFleetEdgeJoinStatusPinned,
} from "../src/daemon-host/fleet/peer.ts";
import { waitForFleetReplicaReady, waitForFleetReplicaSequence } from "../src/daemon-host/fleet/replica-sync.ts";
import { createIdentitySession } from "../src/daemon-host/identity-session.ts";
import { EdgeJoinSshTunnelManager } from "../src/fleet-sync/fleet/edge-join-ssh-tunnel.ts";
import { readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { readReplicaHealth, recordReplicaHealth } from "../src/fleet-sync/fleet/replica-health.ts";
import { accessAdminFixture, edgeJoinCenter } from "./access-admin-service.fixture.ts";
import { runCenterSwitchoverRediscoveryPositiveTest } from "./center-switchover-rediscovery.fixture.ts";
import { fleetEdgeHostFixture } from "./fleet-edge-host.fixture.ts";
import { fleetNodeClaimFixture, localAuthFixture } from "./fleet-node-claim.fixtures.ts";
import { fleetFixture as tlsFleetFixture } from "./fleet-tls-session.fixture.ts";
import { keycloakUrl } from "./keycloak.fixtures.ts";

test(
  "workspace edge config residue is reported during replica startup and RPC preauthorization",
  { timeout: 180_000 },
  async (t) => {
    const f = await fleetNodeClaimFixture(t),
      code = "fleet_edge_config_workspace_residue",
      failures: string[] = [],
      edge = await fleetEdgeHostFixture(t, f, {
        writeEdgeConfig: false,
        humanSession: false,
        useConfiguredIdentity: true,
        beforeOpen: (workspace, userRoot) => {
          writeFileSync(
            path.join(userRoot, "rbac", "config.json"),
            JSON.stringify({
              schema: "harness-managed-rbac/v1",
              mode: "builtin",
              url: "builtin://local/identity",
              realm: "harness",
            }),
          );
          writeFileSync(path.join(workspace, "fleet-edge.json"), "test residue with invalid JSON");
        },
        recordLifecycle: (entry) => {
          if (entry.event === "replica_sync_failed" && entry.code === code) failures.push(String(entry.error));
        },
      });
    const residue = path.join(edge.edgeRoot, "fleet-edge.json"),
      response = await edge.rpc.handle({
        jsonrpc: "2.0",
        id: 801,
        method: "repo.fleet.overview.read",
        params: { repo: { repoId: edge.config.repoId } },
      });
    assert.ok(response && !Array.isArray(response) && "result" in response, JSON.stringify(response));
    const result = response.result as Record<string, unknown>;
    assert.equal(result.code, code, JSON.stringify(response));
    assert.ok(failures.length > 0, "background replica startup records the migration failure");
    for (const message of [String(result.rejectionExplanation), ...failures]) {
      assert.ok(message.includes(JSON.stringify(residue)), message);
      assert.ok(message.includes(JSON.stringify(edge.edgeConfigPath)), message);
      assert.match(message, /caPath/u);
    }
    assert.throws(() => resolveRuntimeLocation(edge.edgeUser, edge.config.repoId), { code });
    assert.equal(readFileSync(residue, "utf8"), "test residue with invalid JSON");
    assert.equal(existsSync(edge.edgeConfigPath), false);
  },
);

async function listenFleetLoginProxy(
  t: TestContext,
  input: { readonly root: string; readonly keycloak: { readonly fetch: typeof fetch } },
): Promise<{
  readonly url: string;
  readonly certificate: string;
  readonly setKeycloakFetch: (fetcher: typeof fetch) => void;
}> {
  let keycloakFetch: typeof fetch | undefined,
    loginUrl = "";
  const certificate = readFileSync(path.join(input.root, "tls.crt"), "utf8"),
    loginServer = createHttpsServer(
      { key: readFileSync(path.join(input.root, "tls.key")), cert: certificate },
      (request, response) => {
        void (async () => {
          let raw = "";
          for await (const chunk of request) raw += String(chunk);
          const answer = await (keycloakFetch ?? input.keycloak.fetch)(`${loginUrl}${request.url}`, {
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
      },
    );
  loginServer.listen(0, "127.0.0.1");
  await once(loginServer, "listening");
  const loginAddress = loginServer.address();
  assert.ok(loginAddress && typeof loginAddress !== "string");
  loginUrl = `https://localhost:${loginAddress.port}`;
  t.after(
    () =>
      new Promise<void>((resolve) => {
        loginServer.closeAllConnections();
        loginServer.close(() => resolve());
      }),
  );
  return {
    url: loginUrl,
    certificate,
    setKeycloakFetch: (fetcher) => {
      keycloakFetch = fetcher;
    },
  };
}

test(
  "a successful edge sync persists its connection and starts the resident stream",
  { timeout: 180_000 },
  async (t) => {
    let publishedAuthority: {
      readonly url: string;
      readonly realm: string;
      readonly clientId: string;
      readonly browserUrl?: string;
      readonly servername?: string;
      readonly certificate?: string;
    } | null = null;
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, () => publishedAuthority, true);
    publishedAuthority = {
      url: f.owners.url,
      realm: "tenant-realm",
      clientId: "harness-node-node-one",
    };
    assert.equal(
      (await f.command("center-node", { kind: "task-create", taskId: "synced-0", title: "Synced 0" })).outcome,
      "applied",
    );
    const e = await fleetEdgeHostFixture(t, f, { writeEdgeConfig: false });
    const configFile = fleetEdgeConfigPath(e.edgeUser, "lease-repo");
    assert.equal(existsSync(configFile), false);
    const { schema: _schema, waitTimeoutMs: _wait, ...connection } = e.config;
    let id = 100;
    const edgeSync = async (payload: Record<string, unknown>) => {
      id += 1;
      const response = await e.rpc.handle({
        jsonrpc: "2.0",
        id,
        method: "daemon.fleet.edge.sync",
        params: { payload: { ...payload, workspaceRoot: e.edgeRoot, timeoutMs: 30_000 } },
      });
      if (!response || Array.isArray(response) || !("result" in response))
        throw new Error(`edge sync failed: ${JSON.stringify(response)}`);
      return response.result as Record<string, unknown>;
    };

    const first = await edgeSync(connection);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.outcome, "applied");
    const persistedFirst = readFleetEdgeConfig(e.edgeUser, "lease-repo")!;
    const {
      loginUrl: _loginUrl,
      loginRealm: _loginRealm,
      writerEpoch: firstWriterEpoch,
      spkiSha256: _firstSpki,
      ...persistedFirstConnection
    } = persistedFirst;
    assert.deepEqual(persistedFirstConnection, connection);
    assert.equal(persistedFirst.loginUrl, publishedAuthority.url);
    assert.equal(persistedFirst.loginRealm, publishedAuthority.realm);
    assert.equal(typeof firstWriterEpoch, "number");
    if (process.platform !== "win32")
      assert.equal(statSync(configFile).mode & 0o777, 0o600, "the file carries the machine credential");

    writeFleetEdgeConfig(e.edgeUser, "lease-repo", {
      ...connection,
      loginUrl: f.owners.url,
      loginRealm: "harness",
      loginServername: "ssh-login.edge.example.test",
      loginBrowserUrl: "https://edge-browser.example.test",
      loginCertificate: "ssh-edge-certificate",
    });
    f.owners.keycloak.interactiveSession(
      "person-one",
      "node-one",
      f.owners.url,
      "device-token-node-one",
      "harness-node-node-one",
    );

    // A changed connection is rewritten and the stream restarts on it; sync waits on the new stream.
    assert.equal(
      (await f.command("center-node", { kind: "task-create", taskId: "synced-1", title: "Synced 1" })).outcome,
      "applied",
    );
    const changed = { ...connection, quotaBytes: connection.quotaBytes * 2 };
    const second = await edgeSync(changed);
    assert.equal(second.ok, true, JSON.stringify(second));
    const persisted = readFleetEdgeConfig(e.edgeUser, "lease-repo")!;
    const {
      loginUrl: _changedLoginUrl,
      loginRealm: _changedLoginRealm,
      loginServername: _changedLoginServername,
      loginBrowserUrl: _changedLoginBrowserUrl,
      loginCertificate: _changedLoginCertificate,
      writerEpoch: _writerEpoch,
      spkiSha256: _spkiSha256,
      ...persistedConnection
    } = persisted;
    assert.deepEqual(persistedConnection, changed);
    assert.equal(persisted?.loginUrl, f.owners.url);
    assert.equal(persisted?.loginRealm, "harness");
    assert.equal(persisted?.loginServername, "ssh-login.edge.example.test");
    assert.equal(persisted?.loginBrowserUrl, "https://edge-browser.example.test");
    assert.equal(persisted?.loginCertificate, "ssh-edge-certificate");
    const listed = await e.command({ kind: "task-list" });
    const rows = listed.rows as Array<{ readonly taskId?: string }>;
    assert.deepEqual(
      rows
        .map((row) => row.taskId)
        .filter((taskId) => taskId?.startsWith("synced-"))
        .sort(),
      ["synced-0", "synced-1"],
    );
  },
);

test(
  "an existing edge config missing loginRealm is repaired from center OIDC discovery",
  { timeout: 180_000 },
  async (t) => {
    let publishedAuthority: { readonly url: string; readonly realm: string; readonly clientId: string } | null = null;
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, () => publishedAuthority, true),
      e = await fleetEdgeHostFixture(t, f),
      current = readFleetEdgeConfig(e.edgeUser, "lease-repo")!;
    publishedAuthority = {
      url: "https://login.example",
      realm: "tenant-realm",
      clientId: "harness-node-node-one",
    };
    writeFleetEdgeConfig(e.edgeUser, "lease-repo", { ...current, loginUrl: f.owners.url });
    const { waitTimeoutMs: _wait, loginUrl: _loginUrl, ...connection } = readFleetEdgeConfig(e.edgeUser, "lease-repo")!;
    const response = await e.rpc.handle({
      jsonrpc: "2.0",
      id: 201,
      method: "daemon.fleet.edge.sync",
      params: { payload: { ...connection, workspaceRoot: e.edgeRoot, timeoutMs: 30_000 } },
    });
    assert.ok(response && !Array.isArray(response) && "result" in response, JSON.stringify(response));
    assert.equal((response.result as Record<string, unknown>).ok, true, JSON.stringify(response.result));
    assert.equal(readFleetEdgeConfig(e.edgeUser, "lease-repo")?.loginUrl, publishedAuthority.url);
    assert.equal(readFleetEdgeConfig(e.edgeUser, "lease-repo")?.loginRealm, publishedAuthority.realm);
  },
);

test(
  "an unattended edge with a legacy config obtains a machine token through its resident replica stream",
  { timeout: 180_000 },
  async (t) => {
    let publishedAuthority: {
      readonly url: string;
      readonly realm: string;
      readonly clientId: string;
      readonly certificate: string;
    } | null = null;
    const f = await fleetNodeClaimFixture(
      t,
      undefined,
      undefined,
      undefined,
      () => publishedAuthority,
      true,
      undefined,
      undefined,
      undefined,
      { replicaAdmission: true, replicationSnapshotWarmEnabled: false },
    );
    const login = await listenFleetLoginProxy(t, { root: f.root, keycloak: f.owners.keycloak });
    publishedAuthority = {
      url: login.url,
      realm: "harness",
      clientId: "harness-node-node-one",
      certificate: login.certificate,
    };
    let machineTokenExchanges = 0;
    const keycloakFetch = f.owners.keycloak.fetch;
    f.owners.keycloak.fetch = (async (input, init) => {
      if (new URL(String(input)).pathname.endsWith("/protocol/openid-connect/token")) {
        const form = init?.body as URLSearchParams;
        if (form.get("grant_type") === "client_credentials" && form.get("client_id") === "harness-node-node-one")
          machineTokenExchanges += 1;
      }
      return keycloakFetch(input, init);
    }) as typeof fetch;

    const edge = await fleetEdgeHostFixture(t, f, {
      humanSession: false,
      beforeOpen: (_edgeRoot, edgeUser) => {
        const config = readFleetEdgeConfig(edgeUser, "lease-repo")!;
        writeFleetEdgeConfig(edgeUser, "lease-repo", { ...config, loginUrl: "https://old-login.example" });
      },
    });
    assert.equal(
      readFleetEdgeConfig(edge.edgeUser, "lease-repo")?.loginRealm,
      undefined,
      "the persisted config predates loginRealm",
    );
    assert.equal(readFleetEdgeConfig(edge.edgeUser, "lease-repo")?.loginUrl, "https://old-login.example");
    const ready = await waitForFleetReplicaReady({ viewRoot: edge.viewRoot, repoId: "lease-repo", nodeId: "node-one" });
    assert.equal(
      ready,
      true,
      JSON.stringify(readReplicaHealth(path.join(edge.viewRoot, "repos", "lease-repo", "views", "node-one"))),
    );
    const generation = readReplicaGeneration(path.join(edge.viewRoot, "repos", "lease-repo", "views", "node-one"));
    assert.equal(generation?.metadata.readerProfile?.personId, "person-one");
    assert.ok(machineTokenExchanges > 0, "the production edge host exchanged its node secret without a human session");

    const { schema: _schema, waitTimeoutMs: _waitTimeoutMs, ...connection } = edge.config,
      sync = await edge.rpc.handle({
        jsonrpc: "2.0",
        id: 301,
        method: "daemon.fleet.edge.sync",
        params: { payload: { ...connection, workspaceRoot: edge.edgeRoot, timeoutMs: 30_000 } },
      });
    assert.ok(sync && !Array.isArray(sync) && "result" in sync, JSON.stringify(sync));
    assert.equal((sync.result as Record<string, unknown>).ok, true, JSON.stringify(sync.result));
    assert.equal(readFleetEdgeConfig(edge.edgeUser, "lease-repo")?.loginUrl, publishedAuthority.url);
    assert.equal(readFleetEdgeConfig(edge.edgeUser, "lease-repo")?.loginRealm, "harness");
    assert.equal(
      await waitForFleetReplicaReady({ viewRoot: edge.viewRoot, repoId: "lease-repo", nodeId: "node-one" }),
      true,
      "the resident stream remains ready after the legacy authority repair",
    );
  },
);

test("a stale humanClientId cannot override the node-derived azp during edge sync", { timeout: 180_000 }, async (t) => {
  const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
  const e = await fleetEdgeHostFixture(t, f);
  f.owners.keycloak.interactiveSession(
    "person-one",
    "node-one",
    f.owners.url,
    "device-token-node-one",
    "harness-node-node-one",
  );
  const observedAzp: unknown[] = [],
    keycloakFetch = f.owners.keycloak.fetch;
  f.owners.keycloak.fetch = (async (input, init) => {
    const response = await keycloakFetch(input, init);
    if (String(input).endsWith("/protocol/openid-connect/token/introspect")) {
      const claims = (await response.clone().json()) as { readonly azp?: unknown };
      observedAzp.push(claims.azp);
    }
    return response;
  }) as typeof fetch;
  const { waitTimeoutMs: _wait, ...connection } = readFleetEdgeConfig(e.edgeUser, "lease-repo")!,
    sync = async () => {
      const response = await e.rpc.handle({
        jsonrpc: "2.0",
        id: 200,
        method: "daemon.fleet.edge.sync",
        params: { payload: { ...connection, workspaceRoot: e.edgeRoot, timeoutMs: 30_000 } },
      });
      assert.ok(response && !Array.isArray(response), JSON.stringify(response));
      return "result" in response ? (response.result as Record<string, unknown>) : {};
    };
  const { viewRoot: _viewRoot, ...connectionOnly } = connection;
  writeFleetEdgeConfig(e.edgeUser, "lease-repo", connection);
  writeFileSync(
    fleetEdgeConfigPath(e.edgeUser, "lease-repo"),
    JSON.stringify({ schema: "fleet-edge-config/v2", ...connectionOnly, humanClientId: "harness-gui" }),
  );
  const synced = await sync();
  assert.equal(observedAzp[0], "harness-node-node-one");
  assert.equal(synced.ok, true, JSON.stringify(synced));
  assert.equal(synced.outcome, "applied", JSON.stringify(synced));
  const persisted = JSON.parse(readFileSync(fleetEdgeConfigPath(e.edgeUser, "lease-repo"), "utf8")) as Record<
    string,
    unknown
  >;
  assert.equal(Object.hasOwn(persisted, "humanClientId"), false);
});

test(
  "edge sync refuses an origin whose default branch history does not contain the center head",
  { timeout: 180_000 },
  async (t) => {
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true),
      centerOrigin = path.join(f.root, "center-origin.git"),
      centerBranch = execFileSync("git", ["-C", f.repo, "symbolic-ref", "--short", "HEAD"], {
        encoding: "utf8",
      }).trim();
    execFileSync("git", ["init", "--bare", "-q", centerOrigin]);
    execFileSync("git", ["-C", f.repo, "remote", "add", "origin", centerOrigin]);
    execFileSync("git", ["-C", f.repo, "push", "-q", "-u", "origin", centerBranch]);
    execFileSync("git", ["--git-dir", centerOrigin, "symbolic-ref", "HEAD", `refs/heads/${centerBranch}`]);
    const wrongSource = path.join(f.root, "wrong-source"),
      wrongOrigin = path.join(f.root, "wrong-origin.git");
    execFileSync("git", ["init", "-q", "-b", centerBranch, wrongSource]);
    execFileSync("git", [
      "-C",
      wrongSource,
      "-c",
      "user.name=Edge Test",
      "-c",
      "user.email=edge@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "unrelated repository",
    ]);
    execFileSync("git", ["clone", "--quiet", "--bare", wrongSource, wrongOrigin]);
    execFileSync("git", ["--git-dir", wrongOrigin, "symbolic-ref", "HEAD", `refs/heads/${centerBranch}`]);
    const e = await fleetEdgeHostFixture(t, f),
      { waitTimeoutMs: _wait, ...connection } = readFleetEdgeConfig(e.edgeUser, "lease-repo")!;
    execFileSync("git", ["-C", e.edgeRoot, "branch", "-M", centerBranch]);
    execFileSync("git", ["-C", e.edgeRoot, "remote", "add", "origin", wrongOrigin]);
    const response = await e.rpc.handle({
      jsonrpc: "2.0",
      id: 301,
      method: "daemon.fleet.edge.sync",
      params: { payload: { ...connection, workspaceRoot: e.edgeRoot, timeoutMs: 30_000 } },
    });
    assert.ok(response && !Array.isArray(response) && "result" in response, JSON.stringify(response));
    assert.equal((response.result as Record<string, unknown>).code, "edge_origin_mismatch", JSON.stringify(response));
    assert.match(
      String((response.result as Record<string, unknown>).rejectionExplanation),
      new RegExp(`origin's ${centerBranch} default branch history`, "u"),
    );
  },
);

test(
  "edge repoint verifies the replacement lineage and resumes its retained suffix without basebackup",
  { timeout: 180_000 },
  async (t) => {
    let publishedAuthority: import("../src/daemon-host/fleet/command-protocol.ts").FleetLoginAuthority | null = null;
    const f = await fleetNodeClaimFixture(
      t,
      undefined,
      undefined,
      undefined,
      () => publishedAuthority,
      true,
      undefined,
      undefined,
      undefined,
      { replicaAdmission: true, replicationSnapshotWarmEnabled: false },
    );
    const oldLoginProxy = await listenFleetLoginProxy(t, { root: f.root, keycloak: f.owners.keycloak }),
      loginProxy = await listenFleetLoginProxy(t, { root: f.root, keycloak: f.owners.keycloak });
    publishedAuthority = {
      url: oldLoginProxy.url,
      realm: "harness",
      clientId: "harness-node-node-one",
      browserUrl: "https://old-browser.example.test",
      servername: "localhost",
      certificate: oldLoginProxy.certificate,
    };
    await f.command("center-node", { kind: "task-create", taskId: "repoint-base", title: "Repoint base" });
    const e = await fleetEdgeHostFixture(t, f),
      configFile = fleetEdgeConfigPath(e.edgeUser, "lease-repo"),
      certificate = readFileSync(path.join(f.root, "tls.crt")),
      spkiSha256 = createHash("sha256")
        .update(new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" }))
        .digest("hex");
    writeFleetEdgeConfig(e.edgeUser, "lease-repo", { ...readFleetEdgeConfig(e.edgeUser, "lease-repo")!, spkiSha256 });
    const { waitTimeoutMs: _waitTimeoutMs, ...initialConfig } = readFleetEdgeConfig(e.edgeUser, "lease-repo")!;
    const syncResponse = await e.rpc.handle({
      jsonrpc: "2.0",
      id: 770,
      method: "daemon.fleet.edge.sync",
      params: { payload: { ...initialConfig, workspaceRoot: e.edgeRoot, timeoutMs: 30_000 } },
    });
    assert.ok(syncResponse && !Array.isArray(syncResponse) && "result" in syncResponse, JSON.stringify(syncResponse));
    assert.equal((syncResponse.result as Record<string, unknown>).ok, true, JSON.stringify(syncResponse.result));
    const connection = { ...readFleetEdgeConfig(e.edgeUser, "lease-repo")! };
    assert.equal(connection.loginUrl, oldLoginProxy.url);
    assert.equal(
      await waitForFleetReplicaReady({
        viewRoot: e.viewRoot,
        repoId: "lease-repo",
        nodeId: "node-one",
      }),
      true,
    );
    const beforeGeneration = readReplicaGeneration(path.join(e.viewRoot, "repos", "lease-repo", "views", "node-one"))!,
      priorRevision = beforeGeneration.metadata.position.revision,
      localMarker = path.join(e.edgeRoot, "harness", "operator-local.txt");
    writeFileSync(localMarker, "operator-owned state\n");
    const selection = daemonOidcCenterSelections(e.edgeUser),
      selectionValue = {
        issuer: "https://old-center.example.test/realms/harness",
        authority: { url: "https://old-center.example.test", realm: "harness", clientId: "harness-gui" },
      };
    selection.write(e.edgeRoot, selectionValue);
    selection.read(e.edgeRoot);
    selection.write(undefined, selectionValue);
    const oldSelectionFile = path.join(e.edgeUser, "rbac", "oidc-centers", `${selection.key(e.edgeRoot)}.json`);
    const otherSelectionFile = path.join(e.edgeUser, "rbac", "oidc-centers", `${selection.key()}.json`),
      oldConfigIdentity = {
        repoId: connection.repoId,
        host: connection.host,
        port: connection.port,
        caPath: connection.caPath,
        ...(connection.servername ? { servername: connection.servername } : {}),
      },
      viewDir = path.join(e.viewRoot, "repos", "lease-repo", "views", "node-one");
    assert.equal(existsSync(oldSelectionFile), true);
    assert.equal(existsSync(otherSelectionFile), true);
    recordReplicaHealth(viewDir, { syncFailure: { code: "CENTER_MOVED", message: "The old center was retired." } });
    const movedStatus = await e.rpc.handle({
      jsonrpc: "2.0",
      id: 772,
      method: "repo.fleet.overview.read",
      params: { repo: { repoId: "lease-repo" } },
    });
    assert.ok(movedStatus && !Array.isArray(movedStatus) && "result" in movedStatus, JSON.stringify(movedStatus));
    const movedFailure = movedStatus.result as Record<string, unknown>;
    assert.equal(movedFailure.code, "CENTER_MOVED", JSON.stringify(movedFailure));
    assert.match(String(movedFailure.rejectionExplanation), /run ha daemon fleet edge repoint/u);
    recordReplicaHealth(viewDir, { syncFailure: null });
    const backupRepos: string[] = [],
      onBackup = (span: { readonly repoId: string | null }) => {
        if (span.repoId) backupRepos.push(span.repoId);
      };
    fleetBaseBackupTrace.start.subscribe(onBackup);
    t.after(() => fleetBaseBackupTrace.start.unsubscribe(onBackup));

    await f.center.close();
    await f.closeHost(f.host);
    const relocatedHost = await f.openHost();
    publishedAuthority = {
      url: loginProxy.url,
      realm: "harness",
      clientId: "harness-node-node-one",
      browserUrl: "https://relocated-browser.example.test",
      servername: "localhost",
      certificate: loginProxy.certificate,
    };
    const replacement = await f.openCenter(relocatedHost, undefined, { replicationSnapshotWarmEnabled: false }),
      repointPayload = {
        host: "127.0.0.1",
        port: replacement.port,
        caPath: path.join(f.root, "tls.crt"),
        spkiSha256,
        nodeId: "node-one",
        credential: "secret-node-one",
        repoId: "lease-repo",
        viewRoot: connection.viewRoot,
        quotaBytes: connection.quotaBytes,
        workspaceRoot: e.edgeRoot,
        servername: "localhost",
        timeoutMs: 30_000,
        repoint: true,
      };
    const repoint = async (payload: typeof repointPayload) => {
      const response = await e.rpc.handle({
        jsonrpc: "2.0",
        id: 771,
        method: "daemon.fleet.edge.sync",
        params: { payload },
      });
      assert.ok(response && !Array.isArray(response) && "result" in response, JSON.stringify(response));
      return response.result as Record<string, unknown>;
    };
    const beforeRejected = readFileSync(configFile, "utf8");
    const wrongPin = await repoint({ ...repointPayload, spkiSha256: "0".repeat(64) });
    assert.equal(wrongPin.code, "pin_mismatch", JSON.stringify(wrongPin));
    assert.equal(readFileSync(configFile, "utf8"), beforeRejected);
    const fork = await fleetNodeClaimFixture(
      t,
      undefined,
      undefined,
      undefined,
      () => publishedAuthority,
      true,
      undefined,
      undefined,
      undefined,
      { replicaAdmission: true, replicationSnapshotWarmEnabled: false },
    );
    await fork.command("center-node", { kind: "task-create", taskId: "forked-base", title: "Forked base" });
    const forkCA = path.join(fork.root, "tls.crt"),
      forkPin = createHash("sha256")
        .update(new X509Certificate(readFileSync(forkCA)).publicKey.export({ type: "spki", format: "der" }))
        .digest("hex");
    loginProxy.setKeycloakFetch(fork.owners.keycloak.fetch);
    const forked = await repoint({ ...repointPayload, port: fork.center.port, caPath: forkCA, spkiSha256: forkPin });
    loginProxy.setKeycloakFetch(f.owners.keycloak.fetch);
    assert.equal(forked.code, "lineage_tip_mismatch", JSON.stringify(forked));
    assert.equal(readFileSync(configFile, "utf8"), beforeRejected);
    assert.deepEqual(
      readReplicaGeneration(path.join(e.viewRoot, "repos", "lease-repo", "views", "node-one")),
      beforeGeneration,
    );
    assert.equal(
      (
        await f.commandOn(replacement, "center-node", {
          kind: "task-create",
          taskId: "repoint-suffix",
          title: "Repoint suffix",
        })
      ).outcome,
      "applied",
    );
    const receipt = await repoint(repointPayload);
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    assert.equal(receipt.basebackup, false);
    assert.equal(receipt.lastAppliedRevision, priorRevision);
    assert.equal(readFleetEdgeConfig(e.edgeUser, "lease-repo")?.port, replacement.port);
    assert.equal(readFleetEdgeConfig(e.edgeUser, "lease-repo")?.writerEpoch, receipt.writerEpoch);
    assert.equal(readFleetEdgeConfig(e.edgeUser, "lease-repo")?.loginUrl, publishedAuthority.url);
    assert.equal(readFleetEdgeConfig(e.edgeUser, "lease-repo")?.loginRealm, publishedAuthority.realm);
    assert.equal(JSON.parse(readFileSync(oldSelectionFile, "utf8")), null);
    assert.equal(JSON.parse(readFileSync(otherSelectionFile, "utf8")), null);
    assert.equal(selection.read(e.edgeRoot, oldConfigIdentity), undefined);
    assert.equal(selection.read(undefined), undefined);
    const loginRequests: string[] = [],
      loginConfig = readFleetEdgeConfig(e.edgeUser, "lease-repo")!,
      identity = createIdentitySession(e.edgeUser, {
        fetch: (async (input) => {
          loginRequests.push(String(input));
          return Response.json({ issuer: `${publishedAuthority.url}/realms/${publishedAuthority.realm}` });
        }) as typeof fetch,
      }),
      login = await identity.begin("http://127.0.0.1:43123/callback", e.edgeRoot);
    assert.equal(
      loginRequests[0],
      `${publishedAuthority.url}/realms/${publishedAuthority.realm}/.well-known/openid-configuration`,
    );
    assert.equal(new URL(String(login.authorizationUrl)).origin, publishedAuthority.browserUrl);
    assert.equal(readFleetEdgeConfig(e.edgeUser, "lease-repo")?.loginBrowserUrl, publishedAuthority.browserUrl);
    assert.equal(readFleetEdgeConfig(e.edgeUser, "lease-repo")?.loginServername, publishedAuthority.servername);
    assert.equal(readFleetEdgeConfig(e.edgeUser, "lease-repo")?.loginCertificate, publishedAuthority.certificate);
    assert.equal(readFileSync(localMarker, "utf8"), "operator-owned state\n");
    const runtimePeer = runtimeForwardingContext(
      { ...loginConfig, workspaceRoot: e.edgeRoot, caPath: path.join(f.root, "tls.crt") },
      async () => undefined,
    ).runtimeReadPeer;
    await assert.rejects(
      readFleetOperationalClient({
        ...runtimePeer,
        spkiSha256: "0".repeat(64),
        method: "repo.tasks.autoDispatchCandidates",
        payload: {},
      }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "pin_mismatch",
    );
    const taskReceipt = await runFleetEdgeTask({
      payload: {
        ...loginConfig,
        caPath: path.join(f.root, "tls.crt"),
        spkiSha256: "0".repeat(64),
        workspaceRoot: e.edgeRoot,
        action: { kind: "task-create", taskId: "pin-rejected", title: "Pin rejected" },
      },
    });
    assert.equal(taskReceipt.code, "pin_mismatch");
    await assert.rejects(
      readFleetRepositoryMetadataClient({
        ...runtimePeer,
        spkiSha256: "0".repeat(64),
        includeGitMetadata: true,
      }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "pin_mismatch",
    );
    const wrongPinConfig = { ...loginConfig, spkiSha256: "0".repeat(64) };
    writeFleetEdgeConfig(e.edgeUser, "lease-repo", wrongPinConfig);
    const blockedLoginRequests: string[] = [],
      blockedIdentity = createIdentitySession(e.edgeUser, {
        fetch: (async (request) => {
          blockedLoginRequests.push(String(request));
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      });
    await assert.rejects(
      blockedIdentity.begin("http://127.0.0.1:43123/callback", e.edgeRoot),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "pin_mismatch",
    );
    assert.deepEqual(blockedLoginRequests, []);
    writeFleetEdgeConfig(e.edgeUser, "lease-repo", loginConfig);
    const afterGeneration = readReplicaGeneration(path.join(e.viewRoot, "repos", "lease-repo", "views", "node-one"))!;
    assert.equal(afterGeneration.id, beforeGeneration.id);
    assert.equal(afterGeneration.metadata.position.sequence, receipt.replicationSequence);
    assert.equal(readFleetEdgeConfig(e.edgeUser, "lease-repo")?.resumeOnly, undefined);
    assert.deepEqual(backupRepos, []);
  },
);

type TlsFixture = Awaited<ReturnType<typeof tlsFleetFixture>>;
const syncAdmission = (f: TlsFixture, port: number, view: string) =>
  syncFleetEdgeMirror(
    {
      userRoot: f.root,
      payload: {
        host: "127.0.0.1",
        port,
        caPath: f.certFile,
        servername: "localhost",
        nodeId: f.subject.nodeId,
        credential: "machine-secret",
        repoId: f.subject.repoId,
        viewRoot: path.join(f.root, view),
        quotaBytes: 64 * 1024 * 1024,
        workspaceRoot: f.repo,
      },
    },
    async () => `device-token-${f.subject.nodeId}`,
  );

test("default TLS name remains localhost and explicit servername is honored", async (t) => {
  const f = await tlsFleetFixture(t);
  t.after(() => f.close());
  const center = await f.center();
  for (const hostname of [undefined, "localhost", "127.0.0.1"]) {
    const peer = await openPeer({
      readAccessToken: async () => `device-token-${f.subject.nodeId}`,
      hostname,
      port: center.port,
      ca: f.cert,
      nodeId: f.subject.nodeId,
      credential: "machine-secret",
    });
    peer.close();
  }
  await assert.rejects(
    openPeer({
      readAccessToken: async () => `device-token-${f.subject.nodeId}`,
      hostname: "127.0.0.1",
      port: center.port,
      ca: f.cert,
      servername: "wrong.example",
      nodeId: f.subject.nodeId,
      credential: "machine-secret",
    }),
    { code: "ERR_TLS_CERT_ALTNAME_INVALID" },
  );
});

test("internal admission failure retains its code without registration advice", async (t) => {
  const f = await tlsFleetFixture(t);
  t.after(() => f.close());
  const center = await f.center();
  f.failOwnerLookup(new Error("registry unreadable"));
  await assert.rejects(syncAdmission(f, center.port, "failed-edge"), (error: unknown) => {
    assert.equal((error as { code: string }).code, "handler_failed");
    assert.match(String(error), /Center replica admission failed/u);
    assert.doesNotMatch(String(error), /Register the node|credential/u);
    return true;
  });
  assert.match(String((f.transportErrors[0] as { error: unknown }).error), /registry unreadable/u);
});

test("captured worker OOM error reaches the edge without a closed-schema rejection", async (t) => {
  const f = await tlsFleetFixture(t);
  t.after(() => f.close());
  const center = await f.center();
  const message = "Worker terminated due to reaching memory limit: JS heap out of memory";
  f.failOwnerLookup(Object.assign(new Error(message), { code: "ERR_WORKER_OUT_OF_MEMORY" }));
  await assert.rejects(syncAdmission(f, center.port, "oom-edge"), (error: unknown) => {
    assert.equal((error as { code: string }).code, "ERR_WORKER_OUT_OF_MEMORY");
    assert.equal((error as Error).message, `Center replica admission failed: ERR_WORKER_OUT_OF_MEMORY: ${message}`);
    return true;
  });
});

test("a recognized node whose owner lacks the action is told to request a grant", async (t) => {
  const f = await tlsFleetFixture(t);
  t.after(() => f.close());
  f.owners.keycloak.account("person-denied");
  f.owners.keycloak.node(f.subject.nodeId, "person-denied");
  f.owners.keycloak.interactiveSession(
    "person-denied",
    f.subject.nodeId,
    f.owners.url,
    `device-token-${f.subject.nodeId}`,
  );
  const center = await f.center();
  await assert.rejects(syncAdmission(f, center.port, "denied-edge"), (error: unknown) => {
    assert.equal((error as { code: string }).code, "authorization_denied");
    assert.match(String(error), /Ask a center administrator to grant the node's owner repository-read/u);
    return true;
  });
});

test(
  "an invited edge issues a token-free member link for its second device; both sync and wrong-person joins fail",
  { timeout: 240_000 },
  async (t) => {
    const invites = createEdgeJoinStore(),
      sshArgs: (readonly string[])[] = [];
    const fakeChild = (argv: readonly string[]) => {
      const emitter = new EventEmitter() as ChildProcess;
      let stderrListener: ((chunk: string) => void) | undefined;
      const stream = {
        setEncoding() {
          return stream;
        },
        on(event: string, listener: (chunk: string) => void) {
          if (event === "data") stderrListener = listener;
          return stream;
        },
      };
      emitter.stdout = stream as never;
      emitter.stderr = stream as never;
      emitter.kill = () => true;
      const lines: string[] = [];
      for (let i = 0; i < argv.length; i++) {
        if (argv[i] === "-R") {
          const match = /^127\.0\.0\.1:(?:0|\d+):(.+):(\d+)$/u.exec(argv[i + 1] ?? "");
          if (match) {
            const [, host, port] = match;
            lines.push(`Allocated port ${port} for remote forward to ${host}:${port}\n`);
          }
        }
      }
      queueMicrotask(() => {
        for (const line of lines) stderrListener?.(line);
      });
      return emitter;
    };
    const sshTunnels = new EdgeJoinSshTunnelManager({
      spawn: ((_cmd: string, argv: readonly string[]) => {
        sshArgs.push([...argv]);
        return fakeChild(argv);
      }) as never,
    });
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true, {
      edgeJoins: invites,
      sshTunnels,
    });
    f.owners.keycloak.accessAdmin("lease-owner");
    assert.equal(
      (await f.command("center-node", { kind: "task-create", taskId: "joined-0", title: "Joined 0" })).outcome,
      "applied",
    );
    const cert = readFileSync(path.join(f.root, "tls.crt")),
      spkiSha256 = createHash("sha256")
        .update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" }))
        .digest("hex"),
      loginCertificate = cert.toString(),
      loginServer = createHttpsServer(
        { cert, key: readFileSync(path.join(f.root, "tls.key")) },
        (request, response) => {
          if (request.url !== "/realms/harness") {
            response.writeHead(404).end();
            return;
          }
          response.writeHead(200, { "content-type": "application/json" }).end("{}");
        },
      ),
      loginListening = once(loginServer, "listening"),
      harnessYaml = readFileSync(path.join(f.repo, "harness/harness.yaml"), "utf8");
    loginServer.listen(0, "::");
    await loginListening;
    t.after(
      () => new Promise<void>((resolve, reject) => loginServer.close((error) => (error ? reject(error) : resolve()))),
    );
    const loginPort = (loginServer.address() as { port: number }).port,
      loginUrl = `https://localhost:${loginPort}`;
    const memberAdmin = new AccessAdminService(
      createProviderIdentitySession(f.userRoot, { fetch: f.owners.keycloak.fetch }),
      f.userRoot,
      { fetch: f.owners.keycloak.fetch, daemonId: "lease-center", edgeJoins: invites },
    );
    t.after(() => memberAdmin.close());
    const adapter = new KeycloakPolicyAdapter(
      { url: f.owners.url, realm: "harness", resourceServerClientId: "harness-center" },
      f.owners.keycloak.fetch,
    );
    let droppedCredential: string | undefined;
    const center = await f.openCenter(f.host, undefined, {
      ...identityNodeRegistry(async () => ({
        url: f.owners.url,
        realm: "harness",
        clientId: "harness-center",
        accessToken: "center-token",
        provider: adapter,
      })),
      ...{ edgeJoinStatus: (input: { joinId: string; accessToken: string }) => memberAdmin.edgeJoinStatus(input) },
      createMemberEdgeJoin: (repos, person, token) => memberAdmin.createMemberEdgeJoin(repos, person, token),
      edgeJoin: async (input) => {
        const admitted = await memberAdmin.admitEdgeJoin(input);
        const invite = invites.get(input.joinId)!;
        f.owners.keycloak.interactiveSession(
          admitted.personId,
          admitted.nodeId,
          loginUrl,
          `device-token-${admitted.nodeId}`,
          invite.loginClientId,
        );
        if (droppedCredential === undefined) {
          droppedCredential = admitted.credential;
          throw new FleetFault("join_reply_lost", "Admission committed before credential delivery.");
        }
        return {
          joinId: admitted.joinId,
          nodeId: admitted.nodeId,
          personId: admitted.personId,
          credential: admitted.credential,
          repositories: [
            {
              repoId: "lease-repo",
              harnessYaml,
              originUrl: null,
              originPushUrls: [],
              defaultBranch: null,
              defaultBranchCommit: null,
            },
          ],
        };
      },
    });
    saveFleetCenterConfig(f.userRoot, "lease-center", {
      port: center.port,
      bind: "10.211.55.2",
      repoId: "lease-repo",
      keyPath: path.join(f.root, "tls.key"),
      certPath: path.join(f.root, "tls.crt"),
      stateRoot: f.stateRoot,
      quotaBytes: 1024 * 1024,
      externalUrl: `https://localhost:${center.port}`,
    });
    const rbacConfigFile = path.join(f.userRoot, "rbac", "config.json");
    const rbacConfig = JSON.parse(readFileSync(rbacConfigFile, "utf8")) as Record<string, unknown>;
    writeFileSync(
      rbacConfigFile,
      JSON.stringify({
        ...rbacConfig,
        listener: { certificateFile: path.join(f.root, "tls.crt"), port: loginPort, hostname: "localhost" },
      }),
    );
    const link = async (personId: string, pin = spkiSha256, sshReverse = false) => {
      const response = (await f.host.manageRbac(
        {
          operation: "edge-join-create",
          personId,
          repoIds: ["lease-repo"],
          groupIds: ["contributor"],
          ...(sshReverse
            ? { transport: "ssh-reverse", sshTarget: "macbook-air-via-tencent-prod" }
            : { transport: "direct" }),
        },
        localAuthFixture(),
      )) as Record<string, unknown>;
      assert.equal(response.ok, true, JSON.stringify(response));
      let linkStr = response.link as string;
      if (pin !== spkiSha256) {
        const parsed = decodeEdgeJoinLink(linkStr);
        linkStr = encodeEdgeJoinLink({ ...parsed, spkiSha256: pin });
      }
      return { joinId: response.joinId as string, link: linkStr };
    };

    const join = async (nodeId: string, invitation: string, sshReverse = false) => {
      const edge = await fleetEdgeHostFixture(t, f, {
          name: "lease-repo",
          nodeId,
          registerBeforeOpen: false,
          writeEdgeConfig: false,
          oidcPorts: {
            loginAuthority: async () => ({
              url: sshReverse ? `https://127.0.0.1:${loginPort}` : loginUrl,
              ...(sshReverse ? { servername: "localhost", browserUrl: loginUrl } : {}),
              realm: "harness",
              clientId: "harness-gui",
              certificate: loginCertificate,
            }),
          },
          beforeOpen: (edgeRoot) => {
            execFileSync("git", ["-C", edgeRoot, "rm", "--cached", "harness/harness.yaml"]);
            writeFileSync(path.join(edgeRoot, ".gitignore"), "harness/\n.harness/\n");
            execFileSync("git", ["-C", edgeRoot, "add", ".gitignore"]);
            execFileSync("git", [
              "-C",
              edgeRoot,
              "-c",
              "user.name=Edge Test",
              "-c",
              "user.email=edge@example.invalid",
              "commit",
              "-qm",
              "ignore private edge layout",
            ]);
          },
        }),
        workspaceRoot = path.dirname(edge.edgeRoot);
      const initialHead = execFileSync("git", ["-C", edge.edgeRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      const response = await edge.rpc.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "daemon.rbac.manage",
        params: { operation: "edge-join", link: invitation, workspaceRoot },
      });
      assert.equal(
        execFileSync("git", ["-C", edge.edgeRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
        initialHead,
        "edge join must not create a project repository commit",
      );
      assert.equal(
        execFileSync("git", ["-C", edge.edgeRoot, "status", "--porcelain"], { encoding: "utf8" }).trim(),
        "",
        "ignored edge layout and connection files must leave the checkout clean",
      );
      return { edge, response: response as Record<string, unknown>, workspaceRoot };
    };

    const joinedEdges = new Map<string, Awaited<ReturnType<typeof fleetEdgeHostFixture>>>();
    for (const nodeName of ["node-one", "node-two"]) {
      const firstEdge = [...joinedEdges.values()][0];
      const memberReply = firstEdge
        ? await firstEdge.rpc.handle({
            jsonrpc: "2.0",
            id: 21,
            method: "daemon.rbac.manage",
            params: {
              operation: "edge-join-create",
              joinMode: "member-device",
              repoId: "lease-repo",
              repoIds: ["lease-repo"],
            },
          })
        : undefined;
      const memberResult = memberReply?.result as Record<string, unknown> | undefined;
      if (firstEdge) assert.equal(memberResult?.ok, true, JSON.stringify(memberReply));
      const invitation = memberResult
        ? { joinId: String(memberResult.joinId), link: String(memberResult.link) }
        : await link("person-one", spkiSha256, true);
      if (memberResult) assert.equal(Object.hasOwn(decodeEdgeJoinLink(invitation.link), "token"), false);
      if (nodeName === "node-one") {
        assert.ok(sshArgs[0]!.includes(`127.0.0.1:0:10.211.55.2:${center.port}`));
        assert.ok(sshArgs[0]!.includes(`127.0.0.1:0:localhost:${loginPort}`));
      }
      f.owners.keycloak.interactiveSession(
        "person-one",
        nodeName,
        loginUrl,
        `device-token-${nodeName}`,
        decodeEdgeJoinLink(invitation.link).loginClientId,
      );
      const joined = await join(nodeName, invitation.link, nodeName === "node-one"),
        { edge, workspaceRoot } = joined;
      let response = joined.response;
      if (nodeName === "node-one") {
        assert.match(JSON.stringify(response), /join_reply_lost/u);
        assert.equal(existsSync(fleetEdgeConfigPath(edge.edgeUser, "lease-repo")), false);
        assert.equal(existsSync(path.join(workspaceRoot, "lease-repo", "fleet-edge.json")), false);
        response = (await edge.rpc.handle({
          jsonrpc: "2.0",
          id: 22,
          method: "daemon.rbac.manage",
          params: { operation: "edge-join", link: invitation.link, workspaceRoot },
        })) as Record<string, unknown>;
      }
      const result = response.result as Record<string, unknown>;
      assert.equal(result?.ok, true, JSON.stringify(response));
      assert.equal(result.joinId, invitation.joinId);
      assert.equal(result.state, "synced");
      const issuedNodeId = String(result.nodeId);
      const credential = f.owners.keycloak.nodeClients.get(`harness-node-${issuedNodeId}`)!.secret;
      assert.equal(JSON.stringify(response).includes(credential), false, "the receipt carries no credential");
      const repoWorkspace = path.join(workspaceRoot, "lease-repo"),
        config = readFleetEdgeConfig(edge.edgeUser, "lease-repo");
      assert.equal(existsSync(path.join(repoWorkspace, "fleet-edge.json")), false);
      assert.equal(existsSync(path.join(repoWorkspace, "fleet-center-ca.pem")), false);
      assert.equal(existsSync(fleetEdgeCaPath(edge.edgeUser, "lease-repo")), true);
      assert.equal(config?.nodeId, issuedNodeId);
      assert.equal(config?.credential, credential);
      assert.equal(await adapter.authenticateNode(issuedNodeId, credential), true);
      if (nodeName === "node-one") {
        assert.notEqual(credential, droppedCredential);
        assert.equal(await adapter.authenticateNode(issuedNodeId, droppedCredential!), false);
      }
      const count = f.owners.keycloak.nodeClients.size;
      const repeated = await edge.rpc.handle({
        jsonrpc: "2.0",
        id: 23,
        method: "daemon.rbac.manage",
        params: { operation: "edge-join", link: invitation.link, workspaceRoot },
      });
      assert.equal((repeated.result as Record<string, unknown>)?.ok, true, JSON.stringify(repeated));
      assert.equal((repeated.result as Record<string, unknown>).nodeId, issuedNodeId);
      assert.equal(readFleetEdgeConfig(edge.edgeUser, "lease-repo")!.credential, credential);
      assert.equal(f.owners.keycloak.nodeClients.size, count);
      assert.equal(JSON.stringify(repeated).includes(credential), false);
      joinedEdges.set(issuedNodeId, edge);
      if (nodeName === "node-one") {
        assert.equal(config?.host, "127.0.0.1");
        assert.equal(config?.servername, "localhost");
        assert.equal(config?.loginUrl, `https://127.0.0.1:${loginPort}`);
        assert.equal(config?.loginRealm, "harness");
        assert.equal(config?.loginServername, "localhost");
        assert.equal(config?.loginBrowserUrl, loginUrl);
      }
      if (process.platform !== "win32")
        assert.equal(statSync(fleetEdgeConfigPath(edge.edgeUser, "lease-repo")).mode & 0o777, 0o600);
      const tasks = path.join(repoWorkspace, "harness", "tasks");
      assert.ok(
        existsSync(tasks) && readdirSync(tasks).some((name) => name.includes("joined-0")),
        "the first sync mirrors the center's task",
      );
    }

    assert.equal(joinedEdges.size, 2, "the member's second device has an independent node identity");
    const wrongPin = await link("person-one", "f".repeat(64));
    f.owners.keycloak.interactiveSession(
      "person-one",
      "node-three",
      loginUrl,
      "device-token-node-three",
      "harness-gui",
    );
    const pinRefused = await join("node-three", wrongPin.link);
    assert.match(JSON.stringify(pinRefused.response), /pin_mismatch/u);
    assert.equal(
      invites.status(wrongPin.joinId).state,
      "pending",
      "the pin is checked before the invite token is sent",
    );
    assert.equal(existsSync(fleetEdgeConfigPath(pinRefused.edge.edgeUser, "lease-repo")), false);

    f.owners.keycloak.account("person-two");
    const wrongPerson = await link("person-two");
    f.owners.keycloak.interactiveSession("person-one", "node-four", loginUrl, "device-token-node-four", "harness-gui");
    const refused = await join("node-four", wrongPerson.link);
    assert.equal("result" in refused.response && (refused.response.result as { ok?: unknown }).ok === true, false);
    assert.match(JSON.stringify(refused.response), /person_mismatch|another person|human_confirmation_required/u);
    assert.equal(existsSync(fleetEdgeConfigPath(refused.edge.edgeUser, "lease-repo")), false);
    const formerOwnerNodeId = [...joinedEdges.keys()][0]!,
      formerOwnerEdge = joinedEdges.get(formerOwnerNodeId)!;
    f.owners.reassign(formerOwnerNodeId, "person-two");
    assert.equal(f.owners.nodeOwner(formerOwnerNodeId), "person-two");
    const joinedRepoId = readFleetEdgeConfig(formerOwnerEdge.edgeUser, "lease-repo")!.repoId;
    let postJoinId = 100;
    const joinedCreate = async (taskId: string, title: string) => {
      const reply = await formerOwnerEdge.rpc.handle({
        jsonrpc: "2.0",
        id: postJoinId++,
        method: "repo.task.create",
        params: { repo: { repoId: joinedRepoId }, payload: { taskId, title } },
      });
      assert.ok(reply && !Array.isArray(reply) && "result" in reply, JSON.stringify(reply));
      return reply.result as Record<string, unknown>;
    };
    const formerOwnerWrite = await joinedCreate("former-owner-write", "Former owner write");
    assert.equal(formerOwnerWrite.outcome, "applied", JSON.stringify(formerOwnerWrite));
    f.owners.keycloak.endInteractiveSession("device-token-node-one");
    const revokedWrite = await joinedCreate("revoked-user-write", "Revoked user write");
    assert.equal(revokedWrite.code, "human_confirmation_required", JSON.stringify(revokedWrite));
    assert.equal(f.owners.nodeOwner(formerOwnerNodeId), "person-two");
  },
);

test(
  "a dropped admission reply recovers over pinned TLS, persists 0600 credentials and reuses them on repeat join",
  { timeout: 60_000 },
  async (t) => {
    const f = await edgeJoinCenter(t, await accessAdminFixture(t));
    f.keycloak.account("alice");
    f.keycloak.account("bob");
    f.keycloak.permit("alice", "repo-a", ["repository-read"]);
    f.signIn("alice", []);
    const config = readFleetCenterConfig(f.root, "default")!;
    let drop = true;
    const issued: Awaited<ReturnType<typeof f.admin.admitEdgeJoin>>[] = [];
    const center = await listenFleetTls({
      host: { status: () => ({ repos: [] }) } as never,
      stateRoot: path.join(f.root, "recovery-center"),
      port: 0,
      key: readFileSync(config.keyPath),
      cert: readFileSync(config.certPath),
      authenticate: () => false,
      nodeOwner: () => null,
      edgeJoinStatus: (input) => f.admin.edgeJoinStatus(input),
      edgeJoin: async (input) => {
        const result = await f.admin.admitEdgeJoin(input);
        issued.push(result);
        if (drop) {
          drop = false;
          throw new FleetFault("join_reply_lost", "Admission committed before reply delivery.");
        }
        return {
          joinId: result.joinId,
          nodeId: result.nodeId,
          personId: result.personId,
          credential: result.credential,
          repositories: [
            {
              repoId: "repo-a",
              harnessYaml: "schema: harness-anything/v1\n",
              originUrl: null,
              originPushUrls: [],
              defaultBranch: null,
              defaultBranchCommit: null,
            },
          ],
        };
      },
    });
    const servernames: string[] = [],
      tlsOptions = { key: readFileSync(config.keyPath), cert: readFileSync(config.certPath) },
      context = createSecureContext(tlsOptions);
    const proxySockets = new Set<import("node:net").Socket>();
    const proxy = createTlsServer(
      {
        ...tlsOptions,
        SNICallback: (name, done) => {
          servernames.push(name);
          done(null, context);
        },
      },
      (socket) => {
        const upstream = connect({ host: "127.0.0.1", port: center.port, rejectUnauthorized: false });
        proxySockets.add(socket);
        proxySockets.add(upstream);
        socket.on("close", () => proxySockets.delete(socket));
        upstream.on("close", () => proxySockets.delete(upstream));
        socket.pipe(upstream).pipe(socket);
        socket.on("error", () => upstream.destroy());
        upstream.on("error", () => socket.destroy());
      },
    );
    const listening = once(proxy, "listening");
    proxy.listen(0, "127.0.0.1");
    await listening;
    try {
      const proxyPort = (proxy.address() as { port: number }).port;
      const created = await f.run({ operation: "edge-join-create", joinMode: "member-device", repoIds: ["repo-a"] });
      const rawLink = JSON.parse(
        Buffer.from(String(created.link).slice("harness-edge://join/".length), "base64url").toString("utf8"),
      );
      const link = { ...rawLink, loginUrl: "https://login.example", centerOrigin: `https://127.0.0.1:${proxyPort}` };
      f.keycloak.interactiveSession("alice", "existing-device", keycloakUrl, "alice-recovery", link.loginClientId);
      f.keycloak.interactiveSession("bob", "other-device", keycloakUrl, "bob-recovery", link.loginClientId);
      const address = {
        hostname: "127.0.0.1",
        port: proxyPort,
        spkiSha256: link.spkiSha256,
        joinId: link.joinId,
        accessToken: "bob-recovery",
      };
      await assert.rejects(requestFleetEdgeJoinStatusPinned(address), { code: "human_confirmation_required" });
      await probeFleetEdgeCenterAddress({ ...address, servername: "center.example" });
      await assert.rejects(requestFleetEdgeJoinStatusPinned({ ...address, servername: "center.example" }), {
        code: "human_confirmation_required",
      });
      assert.deepEqual(servernames.splice(0), ["center.example", "center.example"]);
      await probeFleetEdgeCenterAddress({ ...address, servername: "[::1]" });
      await assert.rejects(requestFleetEdgeJoinStatusPinned({ ...address, servername: "[::1]" }), {
        code: "human_confirmation_required",
      });
      assert.deepEqual(servernames, []);
      await assert.rejects(probeFleetEdgeCenterAddress({ ...address, spkiSha256: "0".repeat(64) }), {
        code: "pin_mismatch",
      });
      servernames.length = 0;
      const recoveredUser = path.join(f.root, "recovered-user");
      const ports = {
        userRoot: recoveredUser,
        probeLogin: async () => {},
        session: async () => ({
          accessToken: "alice-recovery",
          authority: { url: link.loginUrl, realm: link.loginRealm },
        }),
        beginLogin: async () => assert.fail("already authenticated"),
        register: async () => ({ ok: true }),
        sync: async () => ({ ok: true, knownHead: { sequence: 1 } }),
      };
      const request = {
        link: encodeEdgeJoinLink(link),
        workspaceRoot: path.join(f.root, "recovered-workspaces"),
        quotaBytes: 1024 * 1024,
      };
      const edgeRepo = path.join(request.workspaceRoot, "repo-a");
      mkdirSync(edgeRepo, { recursive: true });
      execFileSync("git", ["init", "-q", "-b", "main", edgeRepo]);
      writeFileSync(path.join(edgeRepo, ".gitignore"), "harness/\n");
      execFileSync("git", ["-C", edgeRepo, "add", ".gitignore"]);
      execFileSync("git", [
        "-C",
        edgeRepo,
        "-c",
        "user.name=Edge Test",
        "-c",
        "user.email=edge@example.invalid",
        "commit",
        "-qm",
        "edge checkout",
      ]);
      await assert.rejects(joinFleetEdge(request, ports), { code: "join_reply_lost" });
      assert.deepEqual(servernames.splice(0), []);
      const recovered = await joinFleetEdge(request, ports),
        saved = readFleetEdgeConfig(recoveredUser, "repo-a")!;
      assert.equal(recovered.state, "synced");
      assert.equal(saved.nodeId, issued[0]!.nodeId);
      assert.notEqual(saved.credential, issued[0]!.credential);
      assert.equal(await f.provider.authenticateNode(saved.nodeId, issued[0]!.credential), false);
      assert.equal(await f.provider.authenticateNode(saved.nodeId, saved.credential), true);
      if (process.platform !== "win32")
        assert.equal(statSync(fleetEdgeConfigPath(recoveredUser, "repo-a")).mode & 0o777, 0o600);
      assert.equal(existsSync(path.join(edgeRepo, "fleet-edge.json")), false);
      assert.equal(existsSync(path.join(edgeRepo, "fleet-center-ca.pem")), false);
      const count = f.keycloak.nodeClients.size;
      writeFleetEdgeConfig(recoveredUser, "repo-a", {
        ...saved,
        waitTimeoutMs: 3456,
        maxAgeMs: 123,
        maxLagRevisions: 2,
        quotaBytes: 64 * 1024 * 1024,
      });
      const repeated = await joinFleetEdge({ link: request.link, workspaceRoot: request.workspaceRoot }, ports);
      assert.deepEqual(servernames, []);
      assert.equal(repeated.nodeId, saved.nodeId);
      assert.equal(readFleetEdgeConfig(recoveredUser, "repo-a")!.credential, saved.credential);
      assert.equal(f.keycloak.nodeClients.size, count);
      assert.equal(JSON.stringify([recovered, repeated, f.journal()]).includes(saved.credential), false);
      const status = await f.admin.edgeJoinStatus({ joinId: link.joinId, accessToken: "alice-recovery" });
      assert.deepEqual(status, { joinId: link.joinId, state: "consumed", nodeId: saved.nodeId });
    } finally {
      for (const socket of proxySockets) socket.destroy();
      await new Promise<void>((resolve, reject) => proxy.close((error) => (error ? reject(error) : resolve())));
      await center.close();
      f.admin.close();
    }
  },
);

test(
  "sync without manual trustAnchors auto-provisions candidate anchors and recovers when old center goes offline or moves",
  { timeout: 180_000 },
  (t) => runCenterSwitchoverRediscoveryPositiveTest(t),
);

async function listenReplicaStartSpyProxy(t: TestContext, root: string, centerPort: number) {
  const tlsOptions = {
      key: readFileSync(path.join(root, "tls.key")),
      cert: readFileSync(path.join(root, "tls.crt")),
    },
    ca = readFileSync(path.join(root, "tls.crt")),
    starts: Array<{ readonly daemonInstanceId?: string; readonly repoId: string }> = [],
    startWaiters: Array<{ readonly count: number; readonly resolve: () => void }> = [],
    activeSockets = new Set<import("node:net").Socket>();
  let latestReplication: {
    readonly client: import("node:net").Socket;
    readonly upstream: import("node:net").Socket;
    holdClose: boolean;
    readonly upstreamClosed: Promise<void>;
  } | null = null;
  const server = createTlsServer(tlsOptions, (client) => {
    const upstream = connect({ host: "127.0.0.1", port: centerPort, ca, servername: "localhost" });
    activeSockets.add(client);
    activeSockets.add(upstream);
    const upstreamClosed = new Promise<void>((resolve) => {
      upstream.once("close", () => {
        activeSockets.delete(upstream);
        resolve();
      });
    });
    const session = { client, upstream, holdClose: false, upstreamClosed };
    let pending = "";
    client.on("data", (chunk: Buffer) => {
      if (!upstream.destroyed) upstream.write(chunk);
      pending += chunk.toString("utf8");
      for (;;) {
        const newline = pending.indexOf("\n");
        if (newline < 0) break;
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (!line.startsWith("{")) continue;
        try {
          const parsed = JSON.parse(line) as { type?: unknown; repoId?: unknown; daemonInstanceId?: unknown };
          if (parsed.type === "replica.start" && typeof parsed.repoId === "string") {
            latestReplication = session;
            starts.push({
              repoId: parsed.repoId,
              ...(typeof parsed.daemonInstanceId === "string" ? { daemonInstanceId: parsed.daemonInstanceId } : {}),
            });
            for (let i = startWaiters.length - 1; i >= 0; i -= 1) {
              if (starts.length >= startWaiters[i]!.count) {
                const [waiter] = startWaiters.splice(i, 1);
                waiter!.resolve();
              }
            }
          }
        } catch (error) {
          consumeKnownError(error);
        }
      }
    });
    upstream.on("data", (chunk: Buffer) => {
      if (!client.destroyed) client.write(chunk);
    });
    const closeUpstreamIfNotHeld = () => {
      activeSockets.delete(client);
      if (!session.holdClose && !upstream.destroyed) upstream.destroy();
    };
    client.on("end", closeUpstreamIfNotHeld);
    client.on("close", closeUpstreamIfNotHeld);
    client.on("error", closeUpstreamIfNotHeld);
    upstream.on("error", () => {
      if (!client.destroyed) client.destroy();
    });
    upstream.on("close", () => {
      if (!client.destroyed) client.destroy();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const socket of activeSockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    port: (server.address() as { port: number }).port,
    starts,
    waitForStarts: (count: number) =>
      starts.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => startWaiters.push({ count, resolve })),
    holdCurrentReplicationUpstreamClose: () => {
      assert.ok(latestReplication, "expected an active replication stream to hold open");
      latestReplication.holdClose = true;
      return { upstreamClosed: latestReplication.upstreamClosed };
    },
  };
}

test(
  "config-triggered replica sync restart reuses daemonInstanceId for immediate takeover while distinct hosts stay mutually exclusive",
  { timeout: 180_000 },
  async (t) => {
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
    const proxy = await listenReplicaStartSpyProxy(t, f.root, f.center.port);
    const e1Failures: Array<{ readonly code?: string; readonly error?: string }> = [];
    const e1 = await fleetEdgeHostFixture(t, f, {
      name: "edge-one",
      centerPort: proxy.port,
      writeEdgeConfig: false,
      recordLifecycle: (entry) => {
        if (entry.event === "replica_sync_failed") {
          e1Failures.push({
            code: typeof entry.code === "string" ? entry.code : undefined,
            error: typeof entry.error === "string" ? entry.error : undefined,
          });
        }
      },
    });
    const { schema: _schema, waitTimeoutMs: _wait, ...connection } = e1.config;
    let rpcId = 200;
    const edgeSync = async (payload: Record<string, unknown>) => {
      rpcId += 1;
      const response = await e1.rpc.handle({
        jsonrpc: "2.0",
        id: rpcId,
        method: "daemon.fleet.edge.sync",
        params: { payload: { ...payload, workspaceRoot: e1.edgeRoot, timeoutMs: 30_000 } },
      });
      assert.ok(response && !Array.isArray(response) && "result" in response, JSON.stringify(response));
      return response.result as Record<string, unknown>;
    };

    const first = await edgeSync(connection);
    assert.equal(first.ok, true, JSON.stringify(first));
    await proxy.waitForStarts(1);
    const firstInstanceId = proxy.starts[0]?.daemonInstanceId;
    assert.equal(typeof firstInstanceId, "string");
    assert.ok(firstInstanceId && firstInstanceId.length > 0);

    // Keep the outgoing center-side replication socket open across client abort to simulate a
    // half-open TCP teardown race when config change restarts runFleetReplicaSync.
    const held = proxy.holdCurrentReplicationUpstreamClose();
    const second = await edgeSync({ ...connection, quotaBytes: connection.quotaBytes * 2 });
    assert.equal(second.ok, true, JSON.stringify(second));
    await proxy.waitForStarts(2);
    const secondInstanceId = proxy.starts[1]?.daemonInstanceId;
    assert.equal(
      secondInstanceId,
      firstInstanceId,
      "config-triggered restart within the same openDaemonHost must reuse daemonInstanceId",
    );
    await held.upstreamClosed;
    assert.deepEqual(
      e1Failures.filter(
        (entry) =>
          entry.code === "replica_duplicate_connection" || entry.error?.includes("replica_duplicate_connection"),
      ),
      [],
      "same-host config restart must not trigger replica_duplicate_connection",
    );

    // A distinct openDaemonHost instance for the same nodeId must allocate a distinct
    // daemonInstanceId and remain rejected by duplicate-connection protection while e1 is live.
    let resolveDuplicate!: () => void;
    const duplicateObserved = new Promise<void>((resolve) => {
      resolveDuplicate = resolve;
    });
    const e2Failures: string[] = [];
    const e2 = await fleetEdgeHostFixture(t, f, {
      name: "edge-dup",
      centerPort: proxy.port,
      recordLifecycle: (entry) => {
        if (entry.event === "replica_sync_failed") {
          const message = String(entry.error ?? "");
          e2Failures.push(message);
          if (message.includes("replica_duplicate_connection")) resolveDuplicate();
        }
      },
    });
    await proxy.waitForStarts(3);
    const distinctInstanceId = proxy.starts[2]?.daemonInstanceId;
    assert.equal(typeof distinctInstanceId, "string");
    assert.notEqual(
      distinctInstanceId,
      firstInstanceId,
      "distinct openDaemonHost instances must send distinct daemonInstanceIds",
    );
    await duplicateObserved;
    assert.ok(
      e2Failures.some((message) => message.includes("replica_duplicate_connection")),
      `expected duplicate connection rejection on distinct host, got: ${JSON.stringify(e2Failures)}`,
    );
    assert.equal(e2.config.nodeId, e1.config.nodeId);

    const created = await f.command("center-node", {
      kind: "task-create",
      taskId: "synced-after-dup",
      title: "Synced After Dup",
    });
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    const seq = (created as { readonly replicationSequence?: number }).replicationSequence;
    assert.equal(typeof seq, "number");
    await waitForFleetReplicaSequence(
      { viewRoot: e1.viewRoot, repoId: "lease-repo", nodeId: "node-one" },
      seq!,
      AbortSignal.timeout(30_000),
    );
  },
);
