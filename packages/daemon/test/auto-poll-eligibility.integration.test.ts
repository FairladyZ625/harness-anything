// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { runtimeDefinitionSnapshotArtifact } from "@harness-anything/kernel";
import { pgRuntimeFixture } from "../../storage/test/postgres/pg-runtime.fixture.ts";
import type { DaemonHostApiContext } from "../src/daemon-host/daemon-host-context.ts";
import { hostCodedError } from "../src/daemon-host/daemon-host-errors.ts";
import { createDaemonHostRepositoryApi } from "../src/daemon-host/daemon-host-repository-api.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { runtimeDispatchIdentity } from "../src/daemon-host/task-dispatch-recovery.ts";
import { definition } from "./fixtures/runtime-ingress.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { openBootstrappedRepoCell } from "./repo-settings.fixture.ts";

test("PG center polls reuse both reads across a committed heartbeat and refresh on exit", async (t) => {
  const pg = await pgRuntimeFixture();
  t.after(async () => {
    await pg.pool.end();
    await pg.close();
  });
  // Only this isolated cluster's new connections. Count statement headers, never log values.
  await pg.adminPool.query("ALTER DATABASE postgres SET log_parameter_max_length = 0");
  await pg.adminPool.query("ALTER DATABASE postgres SET log_statement = 'all'");
  const repoId = workspaceId("poll-eligibility"),
    root = path.join(pg.root, "repository"),
    nodePrincipal = { nodeId: "edge-a", personId: "person-1" },
    auth = { transportKind: "fleet-tls" as const, nodePrincipal },
    binding = withPolicyGroup(
      {
        actor: { principal: { personId: nodePrincipal.personId }, executor: null },
        source: { kind: "node" as const, nodeId: nodePrincipal.nodeId },
      },
      "maintainer",
    );
  mkdirSync(root);
  const cell = await openBootstrappedRepoCell({
    rootDir: canonicalRoot(root),
    repoId,
    ownerId: "poll-center",
    mode: "remote-center",
    storage: {
      backend: "postgres",
      connectionString: pg.connectionString,
      authorityConnectionString: pg.managementConnectionString,
      scope: { tenantId: "tenant", projectId: "project", readers: ["person-1"], policyEpoch: 1 },
      materialize: false,
    },
  });
  try {
    const api = createDaemonHostRepositoryApi({
      cells: new Map([[repoId, cell]]),
      binding: async () => binding,
      hostCodedError,
      now: () => new Date().toISOString(),
    } as unknown as DaemonHostApiContext);
    const dispatchKey = "poll-runtime",
      { runtimeSessionId, dispatchId } = runtimeDispatchIdentity(repoId, dispatchKey),
      artifact = runtimeDefinitionSnapshotArtifact(definition),
      session = {
        runtimeSessionId,
        instanceId: definition.instanceId,
        installationId: definition.installationId,
        kindId: definition.kindId,
        definitionSnapshotRef: artifact.ref,
      };
    const append = async (action: Parameters<typeof cell.runtimeIngress>[0]) => {
      const before = cell.status().ledgerRevision!;
      const receipt = await cell.runtimeIngress(action, binding);
      assert.equal(receipt.outcome, "applied", String(receipt.code));
      assert.equal(cell.status().ledgerRevision, before + 1);
      assert.equal(cell.status().projectionWatermark, before + 1);
    };
    await append({
      kind: "event",
      type: "runtime_dispatch_requested",
      opId: "poll-dispatch",
      dispatchContext: { role: null, taskId: null, executionId: null },
      payload: { ...session, dispatchId, dispatchKey, definitionSnapshot: definition },
      resultBody: artifact.body,
    });
    await append({
      kind: "event",
      type: "runtime_session_started",
      opId: "poll-start",
      payload: { ...session, launchGeneration: 1, attachable: true },
    });
    // Asynchronous writer work also reads the head. Attribute polls by their
    // task-page and assignment queries, and report total traffic separately.
    const statements = () =>
      readFileSync(path.join(pg.root, "postgres.log"), "utf8")
        .split(/LOG:\s+(?:statement|execute [^:]+):/gu)
        .slice(1);
    const poll = async (phase: string) => {
      const start = statements().length;
      assert.deepEqual((await api.readNodeAutoDispatchCandidates(repoId, auth)).candidates, []);
      const middle = statements().length;
      assert.deepEqual((await api.readNodeAutoClaimCandidates(repoId, auth)).candidates, []);
      const all = statements();
      const groups = [all.slice(start, middle), all.slice(middle)];
      const sessions = groups.map((group) => group.filter((sql) => /^\s*BEGIN[^\n]*READ ONLY/iu.test(sql)).length);
      const counts = groups.map((group) => group.filter((sql) => /\bFROM\s+ha_projection_meta\b/iu.test(sql)).length);
      const reads = [
        groups[0].filter((sql) => /\bha_task_snapshots\b/u.test(sql)).length,
        groups[1].filter((sql) => /\bha_relations\b/u.test(sql)).length,
      ];
      t.diagnostic(
        `${phase} PG statements [dispatch, claim] = ${JSON.stringify(groups.map((g) => g.length))}, read sessions = ${JSON.stringify(sessions)}, projection cuts = ${JSON.stringify(counts)}, candidate queries = ${JSON.stringify(reads)}`,
      );
      return reads;
    };
    assert.ok((await poll("cold")).every((n) => n > 0));
    assert.deepEqual(await poll("warm"), [0, 0]);
    await append({
      kind: "event",
      type: "runtime_session_liveness_changed",
      opId: "poll-heartbeat",
      payload: { runtimeSessionId, liveness: "stale" },
    });
    const heartbeat = await poll("heartbeat");
    await append({
      kind: "event",
      type: "runtime_session_exited",
      opId: "poll-exit",
      payload: { runtimeSessionId, dispatchId },
    });
    assert.ok((await poll("exit")).every((n) => n > 0));
    assert.deepEqual(heartbeat, [0, 0]);
  } finally {
    await cell.close();
  }
});
