// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { registerDaemonRepo } from "@harness-anything/storage";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { runEdgeAgentScopeAction } from "../src/daemon-host/edge-agent-scope-adapter.ts";
import { listenFleetTls, type FleetTlsCenter } from "../src/daemon-host/fleet/center.ts";
import { runFleetTaskCommandClient } from "../src/daemon-host/fleet/peer.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { fleetHostWriterOptions, fleetNodeOwners } from "./fleet-store.fixture.ts";
import { localAuthFixture } from "./fleet-tls-session.fixture.ts";
import { openBootstrappedRepoCell, registerBootstrappedDaemonRepo } from "./repo-settings.fixture.ts";
import { initRepo } from "./task-surface.fixtures.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const sharedDeclaration = {
  schema: "agent-declaration/v1" as const,
  id: "closeout-reviewer",
  name: "Closeout Reviewer",
  instructions: "Verify task evidence and review readiness.",
  scope: "shared" as const,
  runtimes: [
    { type: "codex", model: "gpt-5.6-sol" },
    { type: "claude", model: "claude-sonnet-4-6" },
    { type: "cursor", model: "composer-1.5" },
  ],
};

function createSelfSignedCert(root: string): { readonly key: Buffer; readonly cert: Buffer } {
  const keyFile = path.join(root, "tls.key"),
    certFile = path.join(root, "tls.crt");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyFile,
      "-out",
      certFile,
      "-subj",
      "/CN=localhost",
      "-days",
      "1",
      "-addext",
      "subjectAltName=DNS:localhost",
    ],
    { stdio: "ignore" },
  );
  return { key: readFileSync(keyFile), cert: readFileSync(certFile) };
}

test(
  "headless remote-center accepts shared agent-install from fleet edge and rejects when no fleet instance matches",
  { timeout: 60_000 },
  async (t) => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-headless-center-agent-"))),
      repo = path.join(root, "center-repo"),
      userRoot = path.join(root, "center-user"),
      stateRoot = path.join(root, "center-state"),
      repoId = "headless-center-repo";
    mkdirSync(repo, { recursive: true });
    initRepo(repo);
    registerBootstrappedDaemonRepo({
      canonicalRoot: repo,
      repoId,
      mode: "remote-center",
      userRoot,
      createConvenienceLinks: false,
    });
    const { key, cert } = createSelfSignedCert(root);
    const owners = await fleetNodeOwners({
      userRoot,
      owners: { "edge-8b": "person-one" },
      repoIds: [repoId],
      localPersonId: "center-owner",
    });
    // Headless center: runtimeDiscover returns [] -> center local runtimeInstances() === [].
    const host = await openDaemonHost({
      daemonId: "headless-center",
      userRoot,
      runtimeDiscover: async () => [],
    });
    let center: FleetTlsCenter | null = null;
    t.after(async () => {
      if (center) await center.close();
      await host.close();
      await owners.close();
      removeTempRepository(root);
    });
    await host.attachmentsSettled();
    assert.deepEqual((await host.runtimeInstance("daemon.runtimeInstance.list", {}, localAuthFixture())).instances, []);

    center = await listenFleetTls({
      host,
      stateRoot,
      ...fleetHostWriterOptions(userRoot, [repoId]),
      key,
      cert,
      replicaDiskQuotaBytes: 64 * 1024 * 1024,
      authenticate: (nodeId, credential) => credential === `secret-${nodeId}`,
      nodeOwner: owners.nodeOwner,
      verifyHuman: owners.verifyHuman,
    });

    const resultNoEdgeRuntime = await runFleetTaskCommandClient({
      port: center.port,
      ca: cert,
      servername: "localhost",
      nodeId: "edge-8b",
      credential: "secret-edge-8b",
      readAccessToken: owners.readAccessToken("edge-8b"),
      runtimeInstances: [],
      opId: randomUUID(),
      repoId,
      taskId: null,
      action: {
        kind: "agent-install",
        declaration: sharedDeclaration,
        expectedVersion: 0,
        idempotencyKey: "headless-shared-install-no-runtime",
      },
      waitMs: 5_000,
    });
    assert.equal(resultNoEdgeRuntime.outcome, "op_rejected", JSON.stringify(resultNoEdgeRuntime));
    assert.equal(resultNoEdgeRuntime.code, "agent_runtime_type_unavailable", JSON.stringify(resultNoEdgeRuntime));

    const edgeReportedInstances = [
      {
        instanceId: "edge-codex",
        kindId: "codex",
        models: ["gpt-5.6-sol"],
        enabled: true,
        source: "discovered" as const,
        capabilities: {
          available: true,
          models: ["gpt-5.6-sol"],
          supportsSteer: false,
        },
        auth: { status: "authenticated" as const },
      },
    ];
    const result = await runFleetTaskCommandClient({
      port: center.port,
      ca: cert,
      servername: "localhost",
      nodeId: "edge-8b",
      credential: "secret-edge-8b",
      readAccessToken: owners.readAccessToken("edge-8b"),
      runtimeInstances: edgeReportedInstances,
      opId: randomUUID(),
      repoId,
      taskId: null,
      action: {
        kind: "agent-install",
        declaration: sharedDeclaration,
        expectedVersion: 0,
        idempotencyKey: "headless-shared-install",
      },
      waitMs: 5_000,
    });
    assert.equal(result.outcome, "applied", JSON.stringify(result));

    // Once an edge has reported its enabled instances, center shared updates (agentId) succeed too.
    const updateResult = await runFleetTaskCommandClient({
      port: center.port,
      ca: cert,
      servername: "localhost",
      nodeId: "edge-8b",
      credential: "secret-edge-8b",
      readAccessToken: owners.readAccessToken("edge-8b"),
      runtimeInstances: edgeReportedInstances,
      opId: randomUUID(),
      repoId,
      taskId: null,
      action: {
        kind: "agent-install",
        agentId: "closeout-reviewer",
        selectionStrategy: "lru",
        expectedVersion: result.revision!,
        idempotencyKey: "headless-shared-update",
      },
      waitMs: 5_000,
    });
    assert.equal(updateResult.outcome, "applied", JSON.stringify(updateResult));

    // Persisted edge runtime instances in node-sessions.json also allow direct center shared installs.
    const centerShared = await host.run(
      repoId,
      {
        kind: "agent-install",
        scope: "shared",
        declaration: {
          ...sharedDeclaration,
          id: "shared-via-persisted-session",
          runtimes: [{ type: "codex", model: "gpt-5.6-sol" }],
        },
        expectedVersion: 0,
        idempotencyKey: "headless-center-local-shared-after-hello",
      },
      localAuthFixture(),
    );
    assert.equal(centerShared.outcome, "applied", JSON.stringify(centerShared));

    // Missing kind / wrong model across the entire fleet still fail with structured errors.
    const wrongKind = await runFleetTaskCommandClient({
      port: center.port,
      ca: cert,
      servername: "localhost",
      nodeId: "edge-8b",
      credential: "secret-edge-8b",
      readAccessToken: owners.readAccessToken("edge-8b"),
      runtimeInstances: edgeReportedInstances,
      opId: randomUUID(),
      repoId,
      taskId: null,
      action: {
        kind: "agent-install",
        declaration: { ...sharedDeclaration, id: "gemini-only", runtimes: [{ type: "gemini" }] },
        expectedVersion: 0,
        idempotencyKey: "headless-shared-wrong-kind",
      },
      waitMs: 5_000,
    });
    assert.equal(wrongKind.outcome, "op_rejected", JSON.stringify(wrongKind));
    assert.equal(wrongKind.code, "agent_runtime_type_unavailable", JSON.stringify(wrongKind));

    const wrongModel = await runFleetTaskCommandClient({
      port: center.port,
      ca: cert,
      servername: "localhost",
      nodeId: "edge-8b",
      credential: "secret-edge-8b",
      readAccessToken: owners.readAccessToken("edge-8b"),
      runtimeInstances: edgeReportedInstances,
      opId: randomUUID(),
      repoId,
      taskId: null,
      action: {
        kind: "agent-install",
        declaration: {
          ...sharedDeclaration,
          id: "missing-model",
          runtimes: [{ type: "codex", model: "gpt-6.1-astra" }],
        },
        expectedVersion: 0,
        idempotencyKey: "headless-shared-wrong-model",
      },
      waitMs: 5_000,
    });
    assert.equal(wrongModel.outcome, "op_rejected", JSON.stringify(wrongModel));
    assert.equal(wrongModel.code, "agent_model_unavailable", JSON.stringify(wrongModel));

    // --scope local on headless center itself remains bound strictly to center's empty local instances.
    const localOnCenter = await host.run(
      repoId,
      {
        kind: "agent-install",
        scope: "local",
        declaration: { ...sharedDeclaration, id: "local-only-center", scope: "local" },
        expectedVersion: 0,
        idempotencyKey: "headless-local-on-center",
      },
      localAuthFixture(),
    );
    assert.equal(localOnCenter.outcome, "op_rejected", JSON.stringify(localOnCenter));
    assert.equal(localOnCenter.code, "agent_runtime_type_unavailable", JSON.stringify(localOnCenter));
  },
);

test(
  "standalone local mode and edge local scope reject incompatible runtime instances",
  { timeout: 60_000 },
  async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-standalone-local-agent-")),
      userRoot = path.join(rootDir, ".daemon-user"),
      repoId = workspaceId("standalone-local-agent");
    initRepo(rootDir);
    mkdirSync(userRoot, { recursive: true });
    const binding = withPolicyGroup(
      { actor: { principal: { personId: "person-local-test" }, executor: null }, source: "local" as const },
      "contributor",
    );
    const cell = await openBootstrappedRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      userRoot,
      ownerId: "standalone-local-test",
      runtimeInstances: () => [],
    });
    t.after(async () => {
      await cell.close();
      removeTempRepository(rootDir);
    });

    const rejectedLocal = await cell.run(
      {
        kind: "agent-install",
        declaration: sharedDeclaration,
        expectedVersion: 0,
        idempotencyKey: "standalone-no-runtime",
      },
      binding,
    );
    assert.equal(rejectedLocal.outcome, "op_rejected", JSON.stringify(rejectedLocal));
    assert.equal(rejectedLocal.code, "agent_runtime_type_unavailable", JSON.stringify(rejectedLocal));

    // Edge --scope local strictly checks edge's own runtimeInstances.
    const edgeRoot = path.join(rootDir, "edge-repo"),
      edgeUser = path.join(rootDir, "edge-user");
    mkdirSync(path.join(edgeRoot, "harness"), { recursive: true });
    writeFileSync(
      path.join(edgeRoot, "harness", "harness.yaml"),
      "schema: harness-anything/v1\nname: edge\nsettings: {}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    initRepo(edgeRoot);
    mkdirSync(edgeUser, { recursive: true });
    registerDaemonRepo({
      canonicalRoot: edgeRoot,
      repoId,
      mode: "remote-edge",
      userRoot: edgeUser,
      createConvenienceLinks: false,
    });
    await assert.rejects(
      () =>
        runEdgeAgentScopeAction({
          userRoot: edgeUser,
          repoId,
          action: {
            kind: "agent-install",
            declaration: { ...sharedDeclaration, scope: "local" },
            scope: "local",
            expectedVersion: 0,
          },
          auth: { transportKind: "unix-socket" },
          binding: async () => binding,
          runtimeInstances: () => [],
          now: () => "2026-12-02T00:00:00.000Z",
          forwardToCenter: async () => {
            throw new Error("local edge install must not forward to center");
          },
        }),
      (error: unknown) => (error as { readonly code?: unknown }).code === "agent_runtime_type_unavailable",
    );
  },
);
