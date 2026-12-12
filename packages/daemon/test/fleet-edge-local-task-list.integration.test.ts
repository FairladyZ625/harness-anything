// harness-test-tier: integration
import { assertPerformanceBudget } from "../../../tools/fixtures/performance-budget.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { managedRbacSessionStore } from "@harness-anything/authorization/keycloak/managed-rbac-service";
import { readDaemonRegistry, sha256Bytes } from "@harness-anything/kernel";
import {
  activateEmptyCanonicalGeneration,
  makeTaskProjection,
  openSqliteEventStore,
  sqliteLedgerPath,
  startBaseBackup,
} from "@harness-anything/storage";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import { readFleetEdgeConfig, writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { openDaemonJsonRpcClientAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import {
  applyFleetMirrorCut,
  fleetMirrorTaskPaths,
  locateFleetMirrorView,
  readFleetMirrorTaskIndexDocuments,
  scanFleetMirrorWorktree,
} from "../src/daemon-host/fleet-edge-mirror.ts";
import { readEdgeRuntimeRepository } from "../src/daemon-host/fleet-edge-runtime-read.ts";
import { readEdgeRepository } from "../src/daemon-host/fleet-edge-task-read.ts";
import { applyFleetMirrorCutInWorker } from "../src/daemon-host/fleet-mirror-materialization-worker.ts";
import { runFleetReplicaStream } from "../src/daemon-host/fleet/peer.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { startDaemon } from "../src/daemon-host/runtime.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import { installReplicaGeneration, readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { readReplicaHealth } from "../src/fleet-sync/fleet/replica-health.ts";
import { waitForDurableCondition } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { materializeCellReplica } from "./edge-repository-cut.fixtures.ts";
import { installCostProbe, resetCostProbe, snapshotCostProbe } from "./fixtures/g1-cost-probe.mjs";
import { eventuallyValue } from "./fixtures/runtime-ingress.ts";
import { fleetEdgeHostFixture } from "./fleet-edge-host.fixture.ts";
import { fleetNodeClaimFixture } from "./fleet-node-claim.fixtures.ts";
import { localAuthFixture } from "./fleet-tls-session.fixture.ts";
import { catchUpReplica } from "./replica-catch-up.fixture.ts";
import { openBootstrappedRepoCell, registerBootstrappedDaemonRepo } from "./repo-settings.fixture.ts";

const quota = 64 * 1024 * 1024;

test(
  "edge task list answers through the edge cell with center-identical rows, reports freshness, and self-heals",
  { timeout: 180_000 },
  async (t) => {
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
    for (let index = 0; index < 3; index += 1)
      assert.equal(
        (await f.command("center-node", { kind: "task-create", taskId: `local-${index}`, title: `Local ${index}` }))
          .outcome,
        "applied",
      );
    // This case drives each pull explicitly, then injects an offline sync failure. Install the
    // config after attachment so a resident reconnect cannot overwrite that failure during a read.
    const e = await fleetEdgeHostFixture(t, f, { writeEdgeConfig: false });
    writeFleetEdgeConfig(e.edgeUser, "lease-repo", e.config);
    const pull = () =>
      catchUpReplica({
        ...f.peer("node-one"),
        viewRoot: e.viewRoot,
        diskQuotaBytes: quota,
      });
    const local = (action: Record<string, unknown> = { kind: "task-list" }) => e.command(action);
    const center = async (action: Record<string, unknown> = { kind: "task-list" }) =>
      (await f.host.run("lease-repo", action as never, localAuthFixture())) as unknown as Record<string, unknown>;
    // The center publishes the read model with the cut it describes: wait for the cut at the ledger
    // head, then one pull carries every task.
    const settle = async (count: number) => {
      await pull();
      assert.equal(
        locateFleetMirrorView(e.viewRoot, "lease-repo")!.schemaGeneration,
        readReplicaGeneration(locateFleetMirrorView(e.viewRoot, "lease-repo")!.viewDir)!.metadata.projectionSchema,
      );
      const answer = await local();
      assert.equal(answer.ok, true, JSON.stringify(answer));
      assert.equal((answer.rows as unknown[]).length, count, JSON.stringify(answer.rows));
      return answer;
    };

    // 1. Only the replica's authorized owner reads it.
    await settle(3);
    e.signIn("person-two");
    assert.equal((await local()).code, "authorization_denied");
    e.signIn("person-one");
    const currentPath = path.join(locateFleetMirrorView(e.viewRoot, "lease-repo")!.viewDir, "current.json");
    const currentWithoutAuthorization = JSON.parse(readFileSync(currentPath, "utf8")) as Record<string, unknown>;
    const admitted = readFileSync(currentPath, "utf8");
    delete (currentWithoutAuthorization.metadata as Record<string, unknown>).readerProfile;
    writeFileSync(currentPath, JSON.stringify(currentWithoutAuthorization));
    assert.equal((await local()).code, "authorization_denied", "a view without authorization metadata is not readable");
    writeFileSync(currentPath, admitted);
    await pull();

    // 2. Past its age budget the answer is still given, marked stale; a pull is a fresh head confirmation.
    const confirmationPath = path.join(locateFleetMirrorView(e.viewRoot, "lease-repo")!.viewDir, "current.json");
    const staleTime = new Date(Date.now() - 300_100);
    utimesSync(confirmationPath, staleTime, staleTime);
    const later = await local();
    assert.equal(later.ok, true, JSON.stringify(later));
    assert.equal((later.rows as unknown[]).length, 3);
    assert.equal((later.freshness as { state: string }).state, "stale");
    assert.match(String(later.warnings), /已 5 分钟未收到中心更新/u);
    assert.match(String(later.summary), /已 5 分钟未收到中心更新/u);
    await f.command("center-node", { kind: "task-progress-append", taskId: "local-0", text: "fresh confirmation" });
    await pull();
    assert.equal(((await local()).freshness as { state: string }).state, "fresh");

    // 3. A new center task arrives with the next pull.
    assert.equal(
      (await f.command("center-node", { kind: "task-create", taskId: "local-3", title: "Local 3" })).outcome,
      "applied",
    );
    await settle(4);

    // 5. With the center gone, local answers stay the center's answers for filters and paging.
    const actions = [
      { kind: "task-list" },
      { kind: "task-list", search: "local 1" },
      { kind: "task-list", limit: 2 },
      { kind: "task-list", status: "planned" },
    ];
    const truths = await Promise.all(actions.map((action) => center(action)));
    const workActions = [{ kind: "work-list" }, { kind: "work-list", all: true }];
    const workTruths = await Promise.all(workActions.map((action) => center(action)));
    await f.center.close();
    for (const [index, action] of actions.entries()) {
      const edge = await local(action),
        truth = truths[index]!;
      assert.equal(edge.ok, true, JSON.stringify(edge));
      assert.deepEqual(edge.rows, truth.rows, JSON.stringify(action));
      assert.deepEqual(edge.page ?? null, truth.page ?? null, JSON.stringify(action));
      assert.equal((edge.freshness as { state: string }).state, "fresh");
      for (const row of edge.rows as readonly { taskId: string }[])
        assert.match(String(edge.summary), new RegExp(row.taskId, "u"));
      assert.match(String(edge.summary), /freshness=fresh/u);
    }
    assert.equal((await local({ kind: "task-list", depth: 0 })).code, "invalid_command");
    for (const [index, action] of workActions.entries()) {
      const edge = await local(action);
      assert.equal(edge.ok, true, JSON.stringify(edge));
      assert.deepEqual(JSON.parse(String(edge.evidence)), JSON.parse(String(workTruths[index]!.evidence)));
    }

    const view = locateFleetMirrorView(e.viewRoot, "lease-repo")!;
    writeFileSync(
      path.join(view.viewDir, "replica-health.json"),
      JSON.stringify({
        rebuildCount: 0,
        lastHeartbeatAt: new Date().toISOString(),
        syncFailure: {
          code: "human_confirmation_required",
          message: "Center refused replication: reader authorization requires confirmation.",
        },
        modelFailure: null,
      }),
    );
    const failedSyncRead = await local();
    assert.equal(failedSyncRead.ok, true, JSON.stringify(failedSyncRead));
    assert.match(JSON.stringify(failedSyncRead.warnings), /human_confirmation_required/u);
    assert.match(JSON.stringify(failedSyncRead.warnings), /Center refused replication/u);

    // 6. An edge that never pulled has no local answer and says so instead of returning an empty list.
    const empty = await fleetEdgeHostFixture(t, f, { name: "edge-empty" });
    assert.equal((await empty.command({ kind: "task-list" })).code, "replica_unavailable");
  },
);

test(
  "an edge write admits the session's interactive client on every center branch, not just metadata",
  { timeout: 180_000 },
  async (t) => {
    // The center audits the human token's `azp` against the invitation's interactive client on every
    // frame an edge sends, not only the two frames that happened to carry it. A device signed in under
    // `harness-gui` must be able to create a task through task.command and the upload frames that
    // precede it; otherwise a live session is refused with human_confirmation_required mid-write.
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
    f.owners.keycloak.interactiveSession(
      "person-one",
      "node-one",
      f.owners.url,
      "device-token-node-one",
      "harness-node-node-one",
    );
    // Join writes fleet-edge.json with the invitation's interactive client before the daemon starts;
    // the fixture writes the file first, so extend it the same way before the resident stream opens.
    const e = await fleetEdgeHostFixture(t, f, { name: "edge-gui" });
    const written = await e.command({ kind: "task-create", taskId: "session-client-write", title: "Session client" });
    assert.equal(written.outcome, "applied", JSON.stringify(written));
  },
);

test(
  "edge task list waits locally for this edge's write cut and times out without returning an older answer",
  { timeout: 180_000 },
  async (t) => {
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
    await f.command("center-node", { kind: "task-create", taskId: "write-read-base", title: "Base" });
    const e = await fleetEdgeHostFixture(t, f);
    await catchUpReplica({
      ...f.peer("node-one"),
      viewRoot: e.viewRoot,
      diskQuotaBytes: quota,
    });
    const written = await e.command({ kind: "task-create", taskId: "independent-write", title: "Independent write" });
    assert.equal(written.outcome, "applied", JSON.stringify(written));
    assert.ok(written.cut);
    const read = await e.command({ kind: "task-list" });
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.ok((read.cut as { revision: number }).revision >= (written.cut as { revision: number }).revision);
    assert.ok((read.rows as { taskId: string }[]).some((row) => row.taskId === "independent-write"));
  },
);

test("same repository pulls keep per-node authorization metadata independent", { timeout: 180_000 }, async (t) => {
  const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
  f.owners.reassign("node-two", "person-two");
  await f.command("center-node", { kind: "task-create", taskId: "dual-owner", title: "Dual owner" });
  const first = path.join(f.root, "view-one"),
    second = path.join(f.root, "view-two");
  await catchUpReplica({
    ...f.peer("node-one"),
    viewRoot: first,
    diskQuotaBytes: quota,
  });
  await catchUpReplica({
    ...f.peer("node-two"),
    viewRoot: second,
    diskQuotaBytes: quota,
  });
  const one = locateFleetMirrorView(first, "lease-repo")!,
    two = locateFleetMirrorView(second, "lease-repo")!;
  assert.deepEqual(one.readerProfile, { personId: "person-one", nodeId: "node-one" });
  assert.deepEqual(two.readerProfile, { personId: "person-two", nodeId: "node-two" });
  assert.notDeepEqual(one.readerProfile, two.readerProfile);
  f.owners.keycloak.revoke("person-one", "lease-repo", ["repository-read"]);
  await assert.rejects(
    runFleetReplicaStream({
      ...f.peer("node-one"),
      viewRoot: first,
      diskQuotaBytes: quota,
    }),
    {
      code: "authorization_denied",
    },
  );
  const edgeOne = await fleetEdgeHostFixture(t, f, { name: "edge-one", viewRoot: first }),
    edgeTwo = await fleetEdgeHostFixture(t, f, {
      name: "edge-two",
      viewRoot: second,
      personId: "person-two",
      nodeId: "node-two",
    });
  assert.equal((await edgeOne.command({ kind: "task-list" })).code, "authorization_denied");
  const allowedTwo = await edgeTwo.command({ kind: "task-list" });
  assert.equal(allowedTwo.ok, true, JSON.stringify(allowedTwo));
});

test(
  "expired edge token reads stale locally when center and Keycloak are unreachable; rejection ends the session",
  { timeout: 180_000 },
  async (t) => {
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
    await f.command("center-node", { kind: "task-create", taskId: "offline-token", title: "Offline token" });
    let rejected = false;
    const e = await fleetEdgeHostFixture(t, f, {
      oidcPorts: {
        fetch: (async () => {
          if (rejected) return Response.json({ error: "invalid_grant" }, { status: 400 });
          throw new TypeError("Keycloak unreachable");
        }) as typeof fetch,
      },
    });
    await catchUpReplica({
      ...f.peer("node-one"),
      viewRoot: e.viewRoot,
      diskQuotaBytes: quota,
    });
    const confirmationPath = path.join(locateFleetMirrorView(e.viewRoot, "lease-repo")!.viewDir, "current.json");
    const staleTime = new Date(Date.now() - 300_100);
    utimesSync(confirmationPath, staleTime, staleTime);
    const store = managedRbacSessionStore(e.edgeUser, e.issuer, "harness");
    const session = JSON.parse(store.read()!);
    store.write(JSON.stringify({ ...session, expiresAt: Date.now() - 1000 }));
    await f.center.close();
    const answer = await e.command({ kind: "task-list" });
    assert.equal(answer.outcome, "applied", JSON.stringify(answer));
    assert.equal((answer.freshness as { state: string }).state, "stale");
    assert.ok((answer.rows as { taskId: string }[]).some((row) => row.taskId === "offline-token"));
    const read = await e.host.read("lease-repo", "repo.tasks.list", {}, localAuthFixture());
    assert.equal((read.freshness as { state: string }).state, "stale");
    const write = await e.host.run(
      "lease-repo",
      { kind: "task-create", taskId: "closed-write", title: "Closed" } as never,
      localAuthFixture(),
    );
    assert.equal(write.code, "oidc_session_unavailable", JSON.stringify(write));
    assert.notEqual(store.read(), undefined);
    rejected = true;
    const rejectedRead = await e.command({ kind: "task-list" });
    assert.equal(rejectedRead.code, "authorization_denied", JSON.stringify(rejectedRead));
    assert.equal(store.read(), undefined);
    const rejectedWrite = await e.host.run(
      "lease-repo",
      { kind: "task-create", taskId: "rejected-write", title: "Rejected" } as never,
      localAuthFixture(),
    );
    assert.equal(rejectedWrite.code, "authentication_required", JSON.stringify(rejectedWrite));
    e.signIn("person-one");
    store.write(
      JSON.stringify({ ...JSON.parse(store.read()!), expiresAt: Date.now() - 1000, sessionExpiresAt: Date.now() - 1 }),
    );
    rejected = false;
    assert.equal((await e.command({ kind: "task-list" })).code, "authorization_denied");
    const expiredWrite = await e.host.run(
      "lease-repo",
      { kind: "task-create", taskId: "expired-write", title: "Expired" } as never,
      localAuthFixture(),
    );
    assert.equal(expiredWrite.code, "authentication_required", JSON.stringify(expiredWrite));
  },
);

test(
  "edge task show answers through the edge cell, field-identical with the center, and self-heals",
  { timeout: 180_000 },
  async (t) => {
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
    assert.equal(
      (await f.command("center-node", { kind: "task-create", taskId: "show-1", title: "Shown locally" })).outcome,
      "applied",
    );
    assert.equal((await f.command("center-node", { kind: "task-start", taskId: "show-1" })).outcome, "applied");
    assert.equal(
      (await f.command("center-node", { kind: "task-progress-append", taskId: "show-1", text: "edge progress row" }))
        .outcome,
      "applied",
    );
    const e = await fleetEdgeHostFixture(t, f);
    const pull = () =>
      catchUpReplica({
        ...f.peer("node-one"),
        viewRoot: e.viewRoot,
        diskQuotaBytes: quota,
      });
    const local = (taskId: string) => e.command({ kind: "task-show", taskId });
    const center = async (taskId: string) =>
      (await f.host.run("lease-repo", { kind: "task-show", taskId } as never, localAuthFixture())) as unknown as {
        readonly outcome: string;
        readonly code?: string;
        readonly evidence?: string;
      };
    const settle = async () => {
      await pull();
    };
    await settle();
    e.signIn("person-two");
    assert.equal((await local("show-1")).code, "authorization_denied");
    e.signIn("person-one");

    // 1. The edge answer is the center's answer, field by field, with the freshness envelope added.
    const edge = await local("show-1"),
      truth = await center("show-1");
    assert.equal(edge.ok, true, JSON.stringify(edge));
    assert.equal(edge.outcome, "applied");
    assert.deepEqual(JSON.parse(String(edge.evidence)), JSON.parse(String(truth.evidence)));
    assert.equal((edge.freshness as { state: string }).state, "fresh");
    assert.match(String(edge.summary), /freshness=fresh/u);
    const payload = JSON.parse(String(edge.evidence)) as {
      readonly task: { readonly title: string };
      readonly progress: readonly unknown[];
      readonly lease: unknown;
    };
    assert.equal(payload.task.title, "Shown locally");
    assert.ok(payload.progress.length >= 1, "the replicated progress table must carry the appended row");
    assert.ok(payload.lease, "the replicated lease table must carry the started task's lease");

    // 2. A task the center does not have is the center's not-found answer, not an empty success.
    const missingEdge = await local("show-missing"),
      missingTruth = await center("show-missing");
    assert.equal(missingEdge.ok, false);
    assert.equal(missingEdge.outcome, missingTruth.outcome);
    assert.equal(missingEdge.code, missingTruth.code);
    assert.ok(typeof missingEdge.code === "string" && missingEdge.code.length > 0, JSON.stringify(missingEdge));

    // 3. Past its age budget the answer is still given, marked stale.
    const confirmationPath = path.join(locateFleetMirrorView(e.viewRoot, "lease-repo")!.viewDir, "current.json");
    const staleTime = new Date(Date.now() - 300_100);
    utimesSync(confirmationPath, staleTime, staleTime);
    const later = await local("show-1");
    assert.equal(later.ok, true);
    assert.equal((later.freshness as { state: string }).state, "stale");
    assert.match(String(later.warnings), /已 5 分钟未收到中心更新/u);

    // 4. This edge's own write is visible to its next read: the read waits for the applied cut.
    const write = await e.command({ kind: "task-create", taskId: "show-2", title: "Written on the edge" });
    assert.equal(write.outcome, "applied", JSON.stringify(write));
    assert.ok(write.cut, JSON.stringify(write));
    const waited = await local("show-2");
    assert.equal(waited.ok, true, JSON.stringify(waited));
    assert.ok((waited.cut as { revision: number }).revision >= (write.cut as { revision: number }).revision);
    assert.match(String(waited.evidence), /Written on the edge/u);

    // 6. With the center gone, the edge still answers with the center's last answer.
    const current = await center("show-1");
    const readSetTruth = await f.host.run(
      "lease-repo",
      { kind: "task-read-set", taskId: "show-1" } as never,
      localAuthFixture(),
    );
    const workTruth = await f.host.run(
      "lease-repo",
      { kind: "work-show", taskId: "show-1" } as never,
      localAuthFixture(),
    );
    const familyActions = [
      { kind: "relation-list" },
      { kind: "relation-triples" },
      { kind: "graph", ref: "task/show-1" },
      { kind: "fact-type-list" },
      { kind: "fact-show", factId: "F-MISSING" },
      { kind: "decision-list" },
      { kind: "decision-show", decisionId: "dec_MISSING" },
      { kind: "decision-validate", all: true },
      { kind: "entity-list", entityKind: "agent" },
      { kind: "entity-get", entityKind: "agent", entityId: "test-agent" },
      { kind: "agent-list" },
      { kind: "agent-inspect", agentId: "test-agent" },
      { kind: "squad-list" },
      { kind: "squad-inspect", squadId: "missing" },
    ];
    const familyTruth = await Promise.all(
      familyActions.map((action) => f.host.run("lease-repo", action as never, localAuthFixture())),
    );
    await f.center.close();
    for (const [index, action] of familyActions.entries()) {
      const answer = await e.command(action),
        truth = familyTruth[index]!;
      assert.equal(answer.outcome, truth.outcome, `${action.kind}: ${JSON.stringify(answer)}`);
      assert.equal(answer.code, truth.code, action.kind);
      assert.ok(answer.cut, `${action.kind} must be answered at the replica cut`);
      if (truth.outcome === "applied")
        assert.deepEqual(JSON.parse(String(answer.evidence)), JSON.parse(String(truth.evidence)), action.kind);
    }
    t.diagnostic(`offline CLI shared query families=${familyActions.length}, center disconnected`);
    const work = await e.command({ kind: "work-show", taskId: "show-1" });
    assert.equal(work.outcome, "applied", JSON.stringify(work));
    assert.deepEqual(JSON.parse(String(work.evidence)), JSON.parse(String(workTruth.evidence)));
    assert.ok(work.cut, "work show must use the replica cut with the center disconnected");
    const readSet = await e.command({ kind: "task-read-set", taskId: "show-1" });
    assert.equal(readSet.outcome, "applied", JSON.stringify(readSet));
    assert.deepEqual(JSON.parse(String(readSet.evidence)), JSON.parse(String(readSetTruth.evidence)));
    assert.ok(readSet.cut, "task-read-set must be served from the replica cut");
    const offline = await local("show-1");
    assert.equal(offline.ok, true, JSON.stringify(offline));
    assert.deepEqual(JSON.parse(String(offline.evidence)), JSON.parse(String(current.evidence)));

    // 7. An edge that never pulled has no local answer and says so.
    const empty = await fleetEdgeHostFixture(t, f, { name: "edge-empty" });
    assert.equal((await empty.command({ kind: "task-show", taskId: "show-1" })).code, "replica_unavailable");
  },
);

test(
  "edge todo list and show read the replicated center view while the center is offline",
  { timeout: 180_000 },
  async (t) => {
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
    const added = await f.command("center-node", { kind: "todo-add", text: "Replicated edge todo" });
    assert.equal(added.outcome, "applied", JSON.stringify(added));
    const e = await fleetEdgeHostFixture(t, f);
    await catchUpReplica({ ...f.peer("node-one"), viewRoot: e.viewRoot, diskQuotaBytes: quota });
    const centerList = await f.host.run("lease-repo", { kind: "todo-list" } as never, localAuthFixture()),
      todoId = (
        JSON.parse(String(centerList.evidence)) as {
          readonly todos: readonly { readonly id: string; readonly text: string }[];
        }
      ).todos.find((todo) => todo.text === "Replicated edge todo")?.id;
    assert.equal(typeof todoId, "string", JSON.stringify(centerList));
    const centerTodoId = todoId as string,
      centerShow = await f.host.run(
        "lease-repo",
        { kind: "todo-show", todoId: centerTodoId } as never,
        localAuthFixture(),
      );

    await f.center.close();
    const edgeList = await e.command({ kind: "todo-list" }),
      edgeShow = await e.command({ kind: "todo-show", todoId: centerTodoId });
    assert.equal(edgeList.outcome, "applied", JSON.stringify(edgeList));
    assert.deepEqual(JSON.parse(String(edgeList.evidence)), JSON.parse(String(centerList.evidence)));
    assert.equal(edgeShow.outcome, "applied", JSON.stringify(edgeShow));
    assert.deepEqual(JSON.parse(String(edgeShow.evidence)), JSON.parse(String(centerShow.evidence)));

    const empty = await fleetEdgeHostFixture(t, f, { name: "edge-empty" });
    assert.equal((await empty.command({ kind: "todo-list" })).code, "replica_unavailable");
  },
);

test("an edge read that cannot reach its own write cut in time says so without reading", async (t) => {
  const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
  const e = await fleetEdgeHostFixture(t, f);
  await catchUpReplica({ ...f.peer("node-one"), viewRoot: e.viewRoot, diskQuotaBytes: quota });
  const view = locateFleetMirrorView(e.viewRoot, "lease-repo", "node-one")!;
  const answer = await readEdgeRepository(
    {
      viewRoot: e.viewRoot,
      nodeId: "node-one",
      repoId: "lease-repo",
      minCut: { revision: view.revision + 1, headDigest: `sha256:${"f".repeat(64)}` },
      writeReadWaitMs: 5,
      action: { kind: "task-show", taskId: "show-1" },
    },
    async () => {
      throw new Error("the minCut wait must not request the center");
    },
    async () => {
      throw new Error("a pending write must not be answered from an older cut");
    },
  );
  assert.equal(answer.code, "write_committed_read_pending");
  assert.equal(answer.outcome, "pending");
});

test(
  "remote-edge startup IPC reads contain center refusal before and after attachment",
  { timeout: 180_000 },
  async (t) => {
    t.diagnostic(
      `environment=${JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version })}`,
    );
    // Reserve and release a fixture-owned ephemeral port; never address a testbed center.
    const unused = net.createServer();
    unused.listen(0, "127.0.0.1");
    await once(unused, "listening");
    const address = unused.address();
    assert.ok(address && typeof address !== "string");
    const port = address.port;
    await new Promise<void>((resolve, reject) => unused.close((error) => (error ? reject(error) : resolve())));
    const probe = net.createConnection({ host: "127.0.0.1", port });
    const [refusal] = await once(probe, "error");
    assert.equal(refusal.code, "ECONNREFUSED");
    t.diagnostic(
      `center-unavailable=${JSON.stringify({ host: "127.0.0.1", port, code: refusal.code, message: refusal.message })}`,
    );
    probe.destroy();

    // No listening center or OpenSSL dependency is needed for transport-refused reads.
    const root = mkdtempSync(path.join(tmpdir(), "ha-startup-read-")),
      repo = path.join(root, "seed");
    t.after(() => removeTempRepository(root));
    mkdirSync(path.join(repo, "harness"), { recursive: true });
    writeFileSync(
      path.join(repo, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: startup-read\nsettings: {}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    // Empty trust material is accepted by TLS; refusal happens before TLS/authentication.
    writeFileSync(path.join(root, "tls.crt"), "");
    const f = {
      root,
      repo,
      center: { port },
      owners: {
        keycloak: {
          fetch: async (): Promise<Response> => {
            throw new Error("Unexpected identity-authority request before replica availability.");
          },
        },
      },
    };
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    // Release first even if an assertion fails, so host.close cannot wait on our barrier.
    t.after(() => release.resolve());
    const e = await fleetEdgeHostFixture(t, f, {
      name: "startup-empty",
      centerPort: port,
      attachTimeoutMs: 120_000,
      waitForAttachments: false,
      runtimeDiscover: () => [],
      openCell: async (input) => {
        assert.equal(input.mode, "remote-edge");
        entered.resolve();
        await release.promise;
        return openBootstrappedRepoCell(input);
      },
    });
    assert.equal(
      readDaemonRegistry({ userRoot: e.edgeUser }).repos.find((row) => row.repoId === e.config.repoId)?.mode,
      "remote-edge",
    );
    const transport = createUnixSocketTransportServer({
      daemonId: "startup-empty-daemon",
      socketPath: localUserDaemonEndpoint(e.edgeUser, "startup-empty-daemon"),
      createProtocolServer: (authContext, emit) =>
        createJsonRpcProtocolServer({ host: e.host, authContext, emit, build: daemonBuildStamp() }),
    });
    await transport.start();
    t.after(() => transport.stop());
    // Match runtime.ts: bind IPC first, then start background attachments.
    e.host.startAttachments();
    await entered.promise;
    let settled = false;
    const settlement = e.host.attachmentsSettled().then(() => {
      settled = true;
    });
    const socket = net.createConnection(transport.endpoint);
    t.after(() => socket.destroy());
    await once(socket, "connect");
    socket.setEncoding("utf8");
    let pending = "";
    const responses: string[] = [];
    let receive: ((line: string) => void) | undefined;
    socket.on("data", (chunk: string) => {
      pending += chunk;
      for (;;) {
        const newline = pending.indexOf("\n");
        if (newline < 0) break;
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (receive) {
          const resolve = receive;
          receive = undefined;
          resolve(line);
        } else responses.push(line);
      }
    });
    let id = 0;
    const request = async (method: string, params: Record<string, unknown>) => {
      const message = { jsonrpc: "2.0", id: ++id, method, params };
      const response = new Promise<string>((resolve) => {
        const buffered = responses.shift();
        if (buffered !== undefined) resolve(buffered);
        else receive = resolve;
      });
      socket.write(`${JSON.stringify(message)}\n`);
      const envelope = JSON.parse(await response);
      assert.equal(envelope.id, message.id);
      return envelope;
    };
    const hello = await request("protocol.hello", {
      protocolVersion: currentDaemonProtocolVersion,
      buildCommit: daemonBuildStamp().commit,
    });
    assert.ok(hello.result, JSON.stringify(hello));
    t.diagnostic(`hello=${JSON.stringify(hello)}`);
    const read = async (phase: string, iteration: number) => {
      assert.equal(settled, phase === "settled");
      assert.equal(
        e.host.status().repos.find((row) => row.repoId === e.config.repoId)?.state,
        phase === "settled" ? "attached" : "warming",
      );
      assert.equal(locateFleetMirrorView(e.viewRoot, e.config.repoId, e.config.nodeId), null);
      const envelope = await request("repo.task.read", {
        repo: { repoId: e.config.repoId },
        payload: { action: { kind: "task-list" } },
      });
      const health = readReplicaHealth(path.join(e.viewRoot, "repos", e.config.repoId, "views", e.config.nodeId));
      t.diagnostic(
        `sample=${JSON.stringify({ phase, iteration, attachmentSettled: settled, method: "repo.task.read", health, envelope })}`,
      );
      if (phase === "opening") assert.equal(health.syncFailure, null, "resident sync starts after attachment");
      assert.equal(envelope.jsonrpc, "2.0");
      assert.equal(envelope.error, undefined);
      assert.equal(envelope.result.command, "task-list");
      assert.equal(envelope.result.ok, false);
      assert.equal(envelope.result.code, phase === "opening" ? "repo_warming" : "replica_unavailable");
      assert.doesNotMatch(JSON.stringify(envelope), /ECONNREFUSED/u);
      assert.equal(settled, phase === "settled");
      return envelope.result;
    };
    let before: Record<string, unknown> | undefined;
    for (let iteration = 1; iteration <= 5; iteration += 1) {
      const result = await read("opening", iteration);
      if (before) assert.deepEqual(result, before);
      before = result;
    }
    release.resolve();
    await settlement;
    assert.equal(e.host.status().repos.find((row) => row.repoId === e.config.repoId)?.state, "attached");
    await eventuallyValue(() =>
      readReplicaHealth(path.join(e.viewRoot, "repos", e.config.repoId, "views", e.config.nodeId)).syncFailure?.code ===
      "ECONNREFUSED"
        ? true
        : null,
    );
    let after: Record<string, unknown> | undefined;
    for (let iteration = 1; iteration <= 5; iteration += 1) {
      const result = await read("settled", iteration);
      if (after) assert.deepEqual(result, after);
      after = result;
    }
  },
);

test("a readable edge generation stays attached when the center sync token fails", { timeout: 180_000 }, async (t) => {
  const fixture = await fleetNodeClaimFixture(t);
  const edge = await fleetEdgeHostFixture(t, fixture, {
    beforeOpen: async (edgeRoot, edgeUser) => {
      // Preserve a previously readable replica while making the local writer fail to attach.
      // This is the path used by a remote edge whose local ledger is unavailable after restart.
      await materializeCellReplica(fixture.repo, "lease-repo", "person-one", edgeUser);
      const config = readFleetEdgeConfig(edgeUser, "lease-repo")!,
        viewRoot = config.viewRoot,
        viewDir = path.join(viewRoot, "repos", "lease-repo", "views", "test-edge");
      writeFleetEdgeConfig(edgeUser, "lease-repo", {
        ...config,
        host: "127.0.0.1",
        port: fixture.center.port,
        caPath: path.join(fixture.root, "tls.crt"),
      });
      writeFileSync(
        path.join(viewDir, "replica-health.json"),
        JSON.stringify({
          rebuildCount: 0,
          lastHeartbeatAt: null,
          syncFailure: { code: "authentication_required", message: "fetch failed" },
          modelFailure: null,
        }),
      );
      const generationTwo = openSqliteEventStore({ repoId: "lease-repo", rootInput: edgeRoot, generation: 2 });
      generationTwo.close();
      mkdirSync(path.dirname(sqliteLedgerPath(edgeRoot, 3)), { recursive: true });
      writeFileSync(`${sqliteLedgerPath(edgeRoot, 3)}.activation.json`, "{}\n");
    },
  });
  const status = edge.host.status().repos.find((repo) => repo.repoId === "lease-repo");
  t.diagnostic(
    JSON.stringify({
      state: status?.state,
      lastError: status?.lastError,
      health: JSON.parse(
        readFileSync(
          path.join(
            readFleetEdgeConfig(edge.edgeUser, "lease-repo")!.viewRoot,
            "repos",
            "lease-repo",
            "views",
            "test-edge",
            "replica-health.json",
          ),
          "utf8",
        ),
      ),
    }),
  );
  assert.equal(status?.mode, "remote-edge");
  assert.equal(status?.state, "attached");
  assert.equal(status?.lastError, null);
});

test(
  "remote-edge mount ignores a stale generation-two ledger from the center mirror",
  { timeout: 180_000 },
  async (t) => {
    const fixture = await fleetNodeClaimFixture(t);
    const edge = await fleetEdgeHostFixture(t, fixture, {
      beforeOpen: (edgeRoot) => {
        const oldLedger = openSqliteEventStore({ repoId: "lease-repo", rootInput: edgeRoot, generation: 2 });
        oldLedger.close();
      },
    });
    const status = edge.host.status().repos.find((repo) => repo.repoId === "lease-repo");
    t.diagnostic(JSON.stringify({ state: status?.state, lastError: status?.lastError, mode: status?.mode }));
    assert.equal(status?.mode, "remote-edge");
    assert.equal(status?.state, "attached");
    assert.equal(status?.lastError, null);
    assert.equal(existsSync(sqliteLedgerPath(edge.edgeRoot, 2)), false);
    assert.equal(existsSync(`${sqliteLedgerPath(edge.edgeRoot, 3)}.activation.json`), true);
  },
);

test(
  "remote-edge mount preserves generation-two data when generation-three activation is corrupt",
  { timeout: 180_000 },
  async (t) => {
    const fixture = await fleetNodeClaimFixture(t);
    const edge = await fleetEdgeHostFixture(t, fixture, {
      beforeOpen: (edgeRoot) => {
        const oldLedger = openSqliteEventStore({ repoId: "lease-repo", rootInput: edgeRoot, generation: 2 });
        oldLedger.close();
        const activationPath = `${sqliteLedgerPath(edgeRoot, 3)}.activation.json`;
        mkdirSync(path.dirname(activationPath), { recursive: true });
        writeFileSync(activationPath, "{}\n");
      },
    });
    const status = edge.host.status().repos.find((repo) => repo.repoId === "lease-repo");
    assert.equal(status?.mode, "remote-edge");
    assert.equal(status?.state, "unavailable");
    assert.equal(existsSync(sqliteLedgerPath(edge.edgeRoot, 2)), true);
  },
);

interface ScaleFixture {
  readonly root: string;
  readonly viewRoot: string;
  readonly repoId: string;
  readonly nodeId: string;
  readonly workspaceRoot: string;
}

async function makeScaleFixture(documentCount: number, packageLookup = false): Promise<ScaleFixture> {
  const root = mkdtempSync(path.join(tmpdir(), "ha-edge-runtime-scale-")),
    repo = path.join(root, "repo"),
    repoId = "scale-repo",
    nodeId = "scale-node",
    viewRoot = path.join(root, "edge"),
    viewDir = path.join(viewRoot, "repos", repoId, "views", nodeId);
  mkdirSync(path.join(repo, "harness"), { recursive: true });
  writeFileSync(
    path.join(repo, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: scale\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Scale Test"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "scale@example.invalid"]);
  execFileSync("git", ["-C", repo, "config", "gc.auto", "0"]);
  execFileSync("git", ["-C", repo, "config", "maintenance.auto", "false"]);
  execFileSync("git", ["-C", repo, "add", "harness"]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "base"]);
  activateEmptyCanonicalGeneration({ repoId, rootInput: repo });
  const ledger = openSqliteEventStore({ repoId, rootInput: repo });
  ledger.close();
  const projection = makeTaskProjection({
    rootDir: repo,
    eventStore: {
      readHead: () => null,
      readBatch: () => ({ sourceRevision: 0, events: [], cursor: null, done: true, accessedItems: 0 }),
      readContentBlob: () => null,
    },
  });
  projection.catchUp();
  const projectionPath = projection.path;
  projection.close();
  const transfer = await startBaseBackup({
      ledgerPath: sqliteLedgerPath(repo),
      projectionPath,
      directory: path.join(root, "transfer"),
    }),
    archive = await transfer.complete;
  await installReplicaGeneration({
    root: viewDir,
    archive: archive.file,
    metadata: archive.metadata,
    sha256: archive.sha256,
    size: archive.size,
    quotaBytes: 64 * 1024 * 1024,
  });
  const generation = readReplicaGeneration(viewDir)!;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(generation.projectionPath);
  try {
    for (let index = 0; index < documentCount; index += 1) {
      const body = Buffer.from(`# document ${index}\n`),
        digest = sha256Bytes(body);
      const objectDir = path.join(
        generation.rootDir,
        ".harness",
        "store",
        "generations",
        String(generation.metadata.ledgerGeneration),
        "objects",
        "sha256",
        digest.slice(0, 2),
      );
      mkdirSync(objectDir, { recursive: true });
      writeFileSync(path.join(objectDir, digest.slice(2)), body);
      const logicalPath = packageLookup
        ? index === 0
          ? "tasks/task-scale/INDEX.md"
          : `tasks/unrelated/artifacts/doc-${index}.md`
        : `tasks/task-scale/artifacts/doc-${index}.md`;
      db.prepare("INSERT INTO document (path, workspace_revision, value_json) VALUES (?, ?, ?)").run(
        logicalPath,
        0,
        JSON.stringify({
          blobSha256: digest,
          size: body.length,
          mediaType: "text/markdown",
        }),
      );
    }
  } finally {
    db.close();
  }
  writeFileSync(
    path.join(viewDir, "current.json"),
    JSON.stringify({
      id: generation.id,
      metadata: {
        ...generation.metadata,
        readerProfile: { personId: "person-scale", nodeId },
      },
    }),
  );
  return { root, viewRoot, repoId, nodeId, workspaceRoot: repo };
}

function readPackageRows(fixture: ScaleFixture): { readonly rows: number; readonly paths: readonly string[] } {
  resetCostProbe();
  const view = locateFleetMirrorView(fixture.viewRoot, fixture.repoId, fixture.nodeId, {
    entriesPrefix: "tasks/task-scale",
  });
  assert.ok(view);
  return { rows: snapshotCostProbe().sqlRowsRead, paths: fleetMirrorTaskPaths(view, "task-scale") };
}

function readScaleRows(fixture: ScaleFixture): number {
  resetCostProbe();
  readEdgeRuntimeRepository(
    {
      viewRoot: fixture.viewRoot,
      repoId: fixture.repoId,
      nodeId: fixture.nodeId,
      workspaceRoot: fixture.workspaceRoot,
      principalId: "person-scale",
    },
    "repo.tasks.runtimeContext.read",
    { taskId: "task-scale" },
  );
  return snapshotCostProbe().sqlRowsRead;
}

test("edge runtime task reads keep SQL row access independent of mirror document count", async (t) => {
  installCostProbe();
  const small = await makeScaleFixture(2);
  const large = await makeScaleFixture(20);
  t.after(() => {
    removeTempRepository(small.root);
    removeTempRepository(large.root);
  });
  const smallRows = readScaleRows(small);
  const largeRows = readScaleRows(large);
  t.diagnostic(JSON.stringify({ smallDocuments: 2, largeDocuments: 20, smallRows, largeRows }));
  assert.ok(largeRows - smallRows <= 2, `row access grew with mirror size: ${smallRows} -> ${largeRows}`);
});

test("dispatched task-package lookup keeps SQL row access independent of unrelated documents", async (t) => {
  installCostProbe();
  const small = await makeScaleFixture(2, true);
  const large = await makeScaleFixture(20, true);
  t.after(() => {
    removeTempRepository(small.root);
    removeTempRepository(large.root);
  });
  const smallRead = readPackageRows(small);
  const largeRead = readPackageRows(large);
  t.diagnostic(
    JSON.stringify({
      smallDocuments: 2,
      largeDocuments: 20,
      smallRows: smallRead.rows,
      largeRows: largeRead.rows,
      smallPaths: smallRead.paths,
      largePaths: largeRead.paths,
    }),
  );
  assert.deepEqual(smallRead.paths, ["tasks/task-scale/INDEX.md"]);
  assert.deepEqual(largeRead.paths, smallRead.paths);
  assert.ok(
    largeRead.rows - smallRead.rows <= 2,
    `package lookup grew with unrelated documents: ${smallRead.rows} -> ${largeRead.rows}`,
  );
});

test("worktree reclaim index lookup keeps SQL row access independent of unrelated mirror documents", async (t) => {
  installCostProbe();
  const small = await makeScaleFixture(2, true);
  const large = await makeScaleFixture(20, true);
  t.after(() => {
    removeTempRepository(small.root);
    removeTempRepository(large.root);
  });
  const readIndices = (fixture: ScaleFixture) => {
    resetCostProbe();
    const view = locateFleetMirrorView(fixture.viewRoot, fixture.repoId, fixture.nodeId, { includeEntries: false });
    assert.ok(view);
    const docs = readFleetMirrorTaskIndexDocuments(view, ["task-scale", "task-absent"]);
    return { rows: snapshotCostProbe().sqlRowsRead, docs };
  };
  const smallRead = readIndices(small);
  const largeRead = readIndices(large);
  assert.equal(smallRead.docs.get("task-scale")?.length, 1);
  assert.equal(smallRead.docs.get("task-absent")?.length, 0);
  assert.equal(largeRead.docs.get("task-scale")?.length, 1);
  assert.ok(
    largeRead.rows - smallRead.rows <= 2,
    `worktree reclaim row access grew with unrelated documents: ${smallRead.rows} -> ${largeRead.rows}`,
  );
});

test("legacy materialization marker without a base does not classify center differences as local edits", async (t) => {
  const fixture = await makeScaleFixture(1);
  t.after(() => removeTempRepository(fixture.root));
  const localPath = path.join(fixture.workspaceRoot, "harness/tasks/task-scale/artifacts/doc-0.md");
  mkdirSync(path.dirname(localPath), { recursive: true });
  writeFileSync(localPath, "legacy local bytes\n");
  const localOnlyPath = path.join(fixture.workspaceRoot, "harness/tasks/task-scale/artifacts/local-only.md");
  writeFileSync(localOnlyPath, "edge-only bytes\n");
  mkdirSync(path.join(fixture.workspaceRoot, ".harness"), { recursive: true });
  writeFileSync(path.join(fixture.workspaceRoot, ".harness/fleet-materialized.json"), JSON.stringify({ revision: 1 }));
  const view = locateFleetMirrorView(fixture.viewRoot, fixture.repoId, fixture.nodeId);
  assert.ok(view);
  const scan = scanFleetMirrorWorktree(view, fixture.workspaceRoot);
  t.diagnostic(
    JSON.stringify({ changes: scan.changes.map(({ path: logical }) => logical), cleanPaths: scan.cleanPaths }),
  );
  assert.deepEqual(
    scan.changes.map(({ path: logical }) => logical),
    ["tasks/task-scale/artifacts/local-only.md"],
  );
  assert.deepEqual(scan.cleanPaths, ["tasks/task-scale/artifacts/doc-0.md"]);
  const applied = applyFleetMirrorCut(fixture.viewRoot, fixture.repoId, fixture.workspaceRoot, "pull");
  assert.deepEqual(applied.dirtyPaths, []);
  assert.equal(readFileSync(localPath, "utf8"), "# document 0\n");
});

test("an unmarked worktree does not report unmaterialized center documents as deletions", async (t) => {
  const fixture = await makeScaleFixture(1);
  t.after(() => removeTempRepository(fixture.root));
  const view = locateFleetMirrorView(fixture.viewRoot, fixture.repoId, fixture.nodeId);
  assert.ok(view);
  const scan = scanFleetMirrorWorktree(view, fixture.workspaceRoot);
  assert.deepEqual(scan.deletedPaths, []);
});

test(
  "unrelated daemon control reads stay responsive during concurrent multi-repository mirror materialization",
  { timeout: 180_000 },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-multi-repo-control-p99-")),
      userRoot = path.join(root, "user"),
      repositoryIds = ["control-a", "control-b", "control-c", "control-d", "control-e"];
    mkdirSync(userRoot, { recursive: true });
    for (const repoId of repositoryIds) {
      const repositoryRoot = path.join(root, repoId);
      mkdirSync(path.join(repositoryRoot, "harness"), { recursive: true });
      writeFileSync(
        path.join(repositoryRoot, "harness/harness.yaml"),
        `schema: harness-anything/v1\nname: ${repoId}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n`,
      );
      execFileSync("git", ["-C", repositoryRoot, "init", "-q"]);
      execFileSync("git", ["-C", repositoryRoot, "config", "user.name", "Control latency test"]);
      execFileSync("git", ["-C", repositoryRoot, "config", "user.email", "control-latency@example.invalid"]);
      execFileSync("git", ["-C", repositoryRoot, "config", "gc.auto", "0"]);
      execFileSync("git", ["-C", repositoryRoot, "config", "maintenance.auto", "false"]);
      execFileSync("git", ["-C", repositoryRoot, "add", "harness"]);
      execFileSync("git", ["-C", repositoryRoot, "commit", "-qm", "fixture repository"]);
      registerBootstrappedDaemonRepo({
        canonicalRoot: repositoryRoot,
        repoId,
        userRoot,
        createConvenienceLinks: false,
      });
    }
    const daemon = await startDaemon({ daemonId: "control-latency", userRoot }),
      closers: Array<() => void> = [],
      busyFixtures: ScaleFixture[] = [];
    t.after(async () => {
      for (const close of closers.splice(0).reverse()) close();
      await daemon.stop();
      for (const fixture of busyFixtures) removeTempRepository(fixture.root);
      removeTempRepository(root);
    });
    const client = await openDaemonJsonRpcClientAt(daemon.endpoint, 5_000, 20_000);
    closers.push(() => client.close());
    await waitForDurableCondition(async () => {
      const snapshot = await client.request("daemon.status", {});
      const repos = snapshot.repos as { readonly repoId: string; readonly state: string }[];
      return repos.length === repositoryIds.length && repos.every((repo) => repo.state === "attached");
    });
    const readSamples = async (sampleCount: number) => {
      const hello: number[] = [],
        status: number[] = [];
      for (let sample = 0; sample < sampleCount; sample += 1) {
        let startedAt = performance.now();
        const handshake = await client.request("protocol.hello", { protocolVersion: currentDaemonProtocolVersion });
        hello.push(performance.now() - startedAt);
        assert.equal(handshake.ok, true);
        startedAt = performance.now();
        const snapshot = await client.request("daemon.status", {});
        status.push(performance.now() - startedAt);
        assert.equal((snapshot.repos as { repoId: string }[]).length, repositoryIds.length);
      }
      return { hello, status };
    };
    const baseline = await readSamples(30);
    for (let index = 0; index < 3; index += 1) busyFixtures.push(await makeScaleFixture(900));
    const materializationStartedAt = performance.now(),
      materialization = Promise.all(
        busyFixtures.map((fixture) =>
          applyFleetMirrorCutInWorker({
            viewRoot: fixture.viewRoot,
            repoId: fixture.repoId,
            workspaceRoot: fixture.workspaceRoot,
          }),
        ),
      ).then((outcomes) => ({
        outcomes,
        durationMs: performance.now() - materializationStartedAt,
      })),
      underLoad = await readSamples(50),
      materialized = await materialization;
    const p99 = (samples: readonly number[]) =>
      [...samples].sort((left, right) => left - right)[Math.ceil(samples.length * 0.99) - 1]!;
    const measurements = {
      repositories: repositoryIds.length,
      concurrentlyMaterializedRepositories: busyFixtures.length,
      documentsPerBusyRepository: 900,
      materializationLoadMs: materialized.durationMs,
      baselineP99Ms: { protocolHello: p99(baseline.hello), daemonStatus: p99(baseline.status) },
      underLoadP99Ms: { protocolHello: p99(underLoad.hello), daemonStatus: p99(underLoad.status) },
      materializationOutcomes: materialized.outcomes.map(({ outcome }) => outcome),
    };
    t.diagnostic(JSON.stringify(measurements));
    assert.deepEqual(measurements.materializationOutcomes, ["applied", "applied", "applied"]);
    assert.ok(
      measurements.underLoadP99Ms.protocolHello <
        Math.max(measurements.materializationLoadMs * 0.5, Math.max(1, measurements.baselineP99Ms.protocolHello) * 8),
      JSON.stringify(measurements),
    );
    assert.ok(
      measurements.underLoadP99Ms.daemonStatus <
        Math.max(measurements.materializationLoadMs * 0.5, Math.max(1, measurements.baselineP99Ms.daemonStatus) * 8),
      JSON.stringify(measurements),
    );
  },
);

async function settledCenter(t: Parameters<typeof fleetNodeClaimFixture>[0], tasks: readonly string[]) {
  const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
  for (const taskId of tasks)
    assert.equal(
      (await f.command("center-node", { kind: "task-create", taskId, title: `Stress ${taskId}` })).outcome,
      "applied",
    );
  const pull = (viewRoot: string, extra: Record<string, unknown> = {}) =>
    catchUpReplica({
      ...f.peer("node-one"),
      viewRoot,
      diskQuotaBytes: quota,
      ...extra,
    });
  return { f, pull };
}

test("edge-local task list reads hold a measured p95 within the stress budget", { timeout: 240_000 }, async (t) => {
  const tasks = Array.from({ length: 12 }, (_value, index) => `p95-${index}`);
  const { f, pull } = await settledCenter(t, tasks);
  const viewRoot = path.join(f.root, "p95-view");
  await pull(viewRoot);
  const e = await fleetEdgeHostFixture(t, f, { viewRoot });
  const local = () => e.command({ kind: "task-list" });
  // The first read pays any pending model build; measure the steady answering path afterwards.
  const warm = await local();
  assert.equal(warm.ok, true, JSON.stringify(warm));
  assert.equal((warm.rows as unknown[]).length, tasks.length);
  const samples: number[] = [];
  for (let index = 0; index < 200; index += 1) {
    const started = performance.now();
    const answer = await local();
    const elapsed = performance.now() - started;
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal((answer.rows as unknown[]).length, tasks.length);
    samples.push(elapsed);
  }
  const percentile = (fraction: number) => {
    const ordered = [...samples].sort((left, right) => left - right);
    return ordered[Math.min(ordered.length - 1, Math.ceil(fraction * ordered.length) - 1)]!;
  };
  const report = {
    samples: samples.length,
    p50Ms: Math.round(percentile(0.5) * 10) / 10,
    p95Ms: Math.round(percentile(0.95) * 10) / 10,
    p99Ms: Math.round(percentile(0.99) * 10) / 10,
    maxMs: Math.round(Math.max(...samples) * 10) / 10,
  };
  t.diagnostic(`edge local read latency: ${JSON.stringify(report)}`);
  assertPerformanceBudget(report.p95Ms, 500, `p95 ${report.p95Ms}ms exceeded the 500ms stress budget`);
});
