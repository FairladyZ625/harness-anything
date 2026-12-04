// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import {
  INITIAL_SETTINGS_V1,
  REPLAY_TASK_GRAPH,
  assignmentRationale,
  type TaskAssignment,
  type TaskClaimScope,
  type TaskProjection,
  type AssignmentRelationLike,
} from "@harness-anything/kernel";
import { emptyTaskLifecycleSnapshot } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract";
import { readClaimableTasks } from "../src/daemon-host/task-claimable-read.ts";
import { readEntityAssignmentDirectory } from "../src/daemon-host/entity-assignment-directory.ts";
import { KeycloakPolicyAdapter } from "@harness-anything/authorization/keycloak";
import { serveKeycloak } from "./keycloak.fixtures.ts";

const now = "2026-10-03T12:00:00.000Z",
  expiresAt = "2026-10-04T12:00:00.000Z";
function row(taskId: string, assignment: TaskAssignment | null): ReturnType<TaskProjection["list"]>["rows"][number] {
  return {
    taskId,
    packagePath: `tasks/${taskId}`,
    generation: "v1",
    workspaceRevision: 1,
    createdAt: now,
    updatedAt: now,
    snapshot: {
      ...emptyTaskLifecycleSnapshot(),
      revision: 1,
      task: {
        schema: "task/v2",
        taskId,
        title: taskId,
        taskClass: "standard",
        status: "planned",
        graph: REPLAY_TASK_GRAPH,
        currentNode: "implementation",
        iteration: 1,
        createdBy: { principal: { personId: "owner" }, executor: null },
        completionGateIds: [],
        presetSnapshotDigest: null,
        pinned: false,
        packageDisposition: "active",
        assignment,
      },
    },
  };
}

function assignmentRelation(taskId: string, assignment: TaskAssignment | null): AssignmentRelationLike | null {
  if (!assignment) return null;
  const assignee = assignment.assignee;
  return {
    sourceRef: `task/${taskId}`,
    targetRef:
      assignee.kind === "team"
        ? `team/${assignee.teamId}`
        : assignee.kind === "node"
          ? `node/${assignee.nodeId}`
          : assignee.nodeId
            ? `node/${assignee.nodeId}`
            : `person/${assignee.personId}`,
    relationType: "assigned-to",
    state: "active",
    rationale: assignmentRationale(assignment.expiresAt),
  };
}

test("fresh claimable query applies three scopes, live membership, task permission and lease without writes", async (t) => {
  const realm = await serveKeycloak();
  t.after(() => realm.close());
  realm.keycloak.account("owner");
  const adapter = new KeycloakPolicyAdapter({
    url: realm.url,
    realm: "harness",
    resourceServerClientId: "harness-center",
  });
  await adapter.syncBasePolicy("center-token");
  await adapter.createTeam("center-token", "Builders");
  const team = (await adapter.readTeams("center-token"))[0]!,
    userId = (await adapter.findUserId("center-token", "owner"))!;
  await adapter.setTeamMember("center-token", team.id, userId, true);
  realm.keycloak.permit("owner", "repo", ["task-start", "task-assign"]);
  const rows = [
      row("task-node", { assignee: { kind: "person", personId: "owner", nodeId: "node-a" }, expiresAt }),
      row("task-other-node", { assignee: { kind: "person", personId: "owner", nodeId: "node-b" }, expiresAt }),
      row("task-person", { assignee: { kind: "person", personId: "owner" }, expiresAt }),
      row("task-team", { assignee: { kind: "team", teamId: team.id }, expiresAt }),
      row("task-free", null),
      row("task-expired", { assignee: { kind: "person", personId: "someone-else" }, expiresAt: now }),
    ],
    assignments = rows.flatMap((entry) => {
      const task = entry.snapshot.task;
      const relation = task ? assignmentRelation(task.taskId, task.assignment) : null;
      return relation ? [relation] : [];
    });
  const binding = {
      actor: { principal: { personId: "owner" }, executor: null },
      source: { kind: "node", nodeId: "node-a" } as const,
      keycloakAuthorization: {
        session: {
          provider: adapter,
          personId: "owner",
          accessToken: "token-owner",
          url: realm.url,
          realm: "harness",
          clientId: "harness-center",
        },
        center: async () => ({
          provider: adapter,
          url: realm.url,
          realm: "harness",
          clientId: "harness-center",
          accessToken: "center-token",
        }),
      },
    },
    page = async () => ({ status: "ready" as const, rows, watermark: 1, sourceRevision: 1, warnings: [] }),
    query = (scope: TaskClaimScope = INITIAL_SETTINGS_V1.fleet.claim.scope as TaskClaimScope) =>
      readClaimableTasks({
        repoId: "repo",
        binding,
        now,
        page,
        readAssignments: async () => assignments,
        settings: { ...INITIAL_SETTINGS_V1, fleet: { ...INITIAL_SETTINGS_V1.fleet, claim: { scope } } },
      }),
    before = JSON.stringify(rows),
    writes = realm.keycloak.writes.length;
  assert.deepEqual(
    (await query()).tasks.map((task) => task.taskId),
    ["task-node"],
  );
  assert.deepEqual(
    (await query("reserved")).tasks.map((task) => task.taskId),
    ["task-node", "task-person", "task-team"],
  );
  assert.deepEqual(
    (await query("startable")).tasks.map((task) => task.taskId),
    ["task-node", "task-person", "task-team", "task-expired", "task-free"],
  );
  assert.equal(JSON.stringify(rows), before);
  const directory = await readEntityAssignmentDirectory("repo", "task/task-node", binding);
  assert.ok(directory.people.some((person) => person.personId === "owner"));
  for (const session of [undefined, { ...binding.keycloakAuthorization.session, personId: "someone-else" }]) {
    await assert.rejects(
      readEntityAssignmentDirectory("repo", "task/task-node", {
        ...binding,
        keycloakAuthorization: { ...binding.keycloakAuthorization, session },
      }),
      { code: "authorization_denied" },
    );
  }
  assert.deepEqual(realm.keycloak.writes.slice(writes), [], "user-session reads do not issue admin writes");
  realm.keycloak.revoke("owner", "repo", ["task-assign"]);
  await assert.rejects(readEntityAssignmentDirectory("repo", "task/task-node", binding), {
    code: "authorization_denied",
  });
  const free = rows.find((entry) => entry.taskId === "task-free")!;
  rows[rows.indexOf(free)] = {
    ...free,
    snapshot: {
      ...free.snapshot,
      lease: {
        schema: "lease/v1",
        taskId: free.taskId,
        executionId: "held-execution",
        actor: binding.actor,
        source: binding.source,
        phase: "held",
        expiresAt,
        ttlMs: 86400000,
        version: 1,
      },
    },
  };
  assert.equal(
    (await query("startable")).tasks.some((task) => task.taskId === free.taskId),
    false,
  );
  await adapter.setTeamMember("center-token", team.id, userId, false);
  assert.deepEqual(
    (await query("reserved")).tasks.map((task) => task.taskId),
    ["task-node", "task-person"],
  );
  realm.keycloak.revoke("owner", "repo", ["task-start"]);
  await assert.rejects(query(), { code: "authorization_denied" });
  await adapter.writeGrant(
    "center-token",
    { groupId: "contributor", resource: "repo:task/task-node", userIds: [userId] },
    ["task-start"],
  );
  assert.deepEqual(
    (await query("startable")).tasks.map((task) => task.taskId),
    ["task-node"],
  );
  await assert.rejects(
    readClaimableTasks({
      repoId: "repo",
      binding: { ...binding, source: "local" },
      now,
      page,
      readAssignments: async () => assignments,
      settings: INITIAL_SETTINGS_V1,
    }),
    { code: "authentication_required" },
  );
  await realm.close();
  await assert.rejects(query());
});

test("live node authorization reads claim candidates under all configured scopes", { timeout: 60_000 }, async (t) => {
  const { fleetNodeClaimFixture } = await import("./fleet-node-claim.fixtures.ts");
  const f = await fleetNodeClaimFixture(t);
  const query = (nodeId = "node-one") =>
    f.host.read("lease-repo", "repo.tasks.claimable", {}, f.owners.auth({ nodeId }));
  const revisions = new Map<string, number>();
  for (const suffix of ["named", "person", "free"]) {
    const created = await f.command("node-one", { kind: "task-create", taskId: `task-${suffix}`, title: suffix });
    assert.equal(created.outcome, "applied");
    revisions.set(`task-${suffix}`, Number(created.receipt?.projection?.revision ?? created.revision ?? 1));
  }
  for (const [suffix, target] of [
    ["named", { nodeId: "node-one" }],
    ["person", { personId: "person-one" }],
  ] as const) {
    const assigned = await f.command("node-one", {
      kind: "task-assign",
      taskId: `task-${suffix}`,
      expectedVersion: revisions.get(`task-${suffix}`),
      ...target,
    });
    assert.equal(assigned.outcome, "applied");
  }
  const ids = (result: Record<string, unknown>) => (result.tasks as { taskId: string }[]).map((task) => task.taskId);
  assert.deepEqual(ids(await query()), ["task-named"]);
  assert.deepEqual(ids(await query("node-two")), []);
  for (const [scope, expected] of [
    ["reserved", ["task-named", "task-person"]],
    ["startable", ["task-named", "task-person", "task-free"]],
  ] as const) {
    const changed = await f.command("node-one", { kind: "settings-update", fleetClaimScope: scope });
    assert.equal(changed.outcome, "applied", JSON.stringify(changed));
    const before = f.eventCount();
    assert.deepEqual(ids(await query()), expected);
    assert.equal(f.eventCount(), before, "candidate reads append no accepted write");
  }
  assert.equal((await f.command("center-node", { kind: "task-start", taskId: "task-free" })).outcome, "applied");
  assert.deepEqual(ids(await query()), ["task-named", "task-person"]);
  f.owners.keycloak.revoke("person-one", "lease-repo", ["task-start"]);
  await assert.rejects(query(), /permission|denied/i);
});

test(
  "task assignment uses the source revision for its first CAS and the relation revision thereafter",
  { timeout: 60_000 },
  async (t) => {
    const { fleetNodeClaimFixture } = await import("./fleet-node-claim.fixtures.ts");
    const { localAuthFixture } = await import("./fleet-runtime-recovery.fixtures.ts");
    const f = await fleetNodeClaimFixture(t);
    const taskId = "task-show-version";
    assert.equal(
      (await f.command("node-one", { kind: "task-create", taskId, title: "expected version visibility" })).outcome,
      "applied",
    );
    // task-show is a center read, not a fleet-forwardable write, so the node reads it off the host.
    const shown = (await f.host.run("lease-repo", { kind: "task-show", taskId }, localAuthFixture())) as {
      readonly revision: number;
      readonly expectedVersion?: number;
      readonly evidence: string;
    };
    const snapshot = JSON.parse(shown.evidence) as { readonly revision: number };
    // The receipt states the task's own projection revision at the top level — the exact value
    // --expected-version validates — and it is not the ledger cut sitting beside it.
    assert.equal(shown.expectedVersion, snapshot.revision);
    assert.equal(shown.expectedVersion, shown.revision);
    t.diagnostic(
      `task-show ${taskId}: revision=${String(shown.revision)} (task CAS revision) ` +
        `expectedVersion=${String(shown.expectedVersion)} (task projection revision)`,
    );
    const assigned = await f.command("node-one", {
      kind: "task-assign",
      taskId,
      expectedVersion: shown.expectedVersion,
      nodeId: "node-one",
    });
    assert.equal(assigned.outcome, "applied");
    const stale = await f.command("node-one", {
      kind: "task-assign",
      taskId,
      expectedVersion: shown.expectedVersion,
      nodeId: "node-two",
    });
    assert.equal(stale.outcome, "op_rejected", JSON.stringify(stale));
    assert.equal(stale.code, "revision_conflict", JSON.stringify(stale));
    t.diagnostic(
      `first assignment used source revision ${String(shown.expectedVersion)}; repeated source fence rejected after relation revision ${String(assigned.revision)}`,
    );
    // A stale fence is this command's own verdict: the center keeps serving every edge.
    const repo = f.host.status().repos.find((row) => row.repoId === "lease-repo");
    t.diagnostic(`center after stale task-assign: ${JSON.stringify(repo)}`);
    assert.equal(repo?.state, "attached", JSON.stringify(repo));
    assert.equal(repo?.causeClass, null, JSON.stringify(repo));
    const next = await f.command("node-one", { kind: "task-create", taskId: "task-after-stale", title: "after stale" });
    assert.equal(next.outcome, "applied", JSON.stringify(next));
  },
);

test(
  "repo.tasks.claimable and readNodeAutoClaimCandidates exclude depends-on and awaits blocked tasks until resolved",
  { timeout: 60_000 },
  async (t) => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const path = await import("node:path");
    const { fleetNodeClaimFixture } = await import("./fleet-node-claim.fixtures.ts");
    const { localAuthFixture } = await import("./fleet-runtime-recovery.fixtures.ts");
    const { waitForFleetPublication } = await import("./fleet-store.fixture.ts");
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
    const localAuth = localAuthFixture();
    const vertical = await f.host.run("lease-repo", { kind: "vertical-declaration-migrate" }, localAuth);
    assert.equal(vertical.outcome, "applied", JSON.stringify(vertical));

    const createAndAssign = async (
      taskId: string,
      extraCreate: Record<string, unknown> = {},
    ): Promise<{ readonly packagePath: string }> => {
      const created = await f.command("node-one", { kind: "task-create", taskId, title: taskId, ...extraCreate });
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      const shown = await f.host.run("lease-repo", { kind: "task-show", taskId }, localAuth);
      const snapshot = JSON.parse(String(shown.evidence)) as { readonly revision: number };
      const assigned = await f.command("node-one", {
        kind: "task-assign",
        taskId,
        expectedVersion: snapshot.revision,
        nodeId: "node-one",
      });
      assert.equal(assigned.outcome, "applied", JSON.stringify(assigned));
      return { packagePath: String((created.receipt as Record<string, unknown>).packagePath) };
    };

    const upstream = await createAndAssign("task-upstream", { presetId: "docs-task", riskTier: "low" });
    await createAndAssign("task-downstream");
    await createAndAssign("task-awaits");

    const depEdge = await f.command("node-one", {
      kind: "relation-relate",
      sourceRef: "task/task-downstream",
      targetRef: "task/task-upstream",
      relationType: "depends-on",
      rationale: "downstream waits for upstream",
      expectedVersion: 0,
    });
    assert.equal(depEdge.outcome, "applied", JSON.stringify(depEdge));

    const awaitsEdge = await f.command("node-one", {
      kind: "relation-relate",
      sourceRef: "task/task-awaits",
      targetRef: "person/person-one",
      relationType: "awaits",
      rationale: "acceptance: confirm prerequisite",
      expectedVersion: 0,
    });
    assert.equal(awaitsEdge.outcome, "applied", JSON.stringify(awaitsEdge));

    const readClaimableIds = async () => {
      const claimable = (await f.host.read(
        "lease-repo",
        "repo.tasks.claimable",
        {},
        f.owners.auth({ nodeId: "node-one" }),
      )) as { readonly tasks: readonly { readonly taskId: string }[] };
      return claimable.tasks.map((task) => task.taskId);
    };
    const readAutoClaimIds = async () => {
      const autoClaim = await f.host.readNodeAutoClaimCandidates("lease-repo", f.owners.auth({ nodeId: "node-one" }));
      return autoClaim.candidates.map((candidate) => candidate.taskId);
    };

    // Both claimable and autoClaimCandidates see only unblocked task-upstream while downstream & awaits are blocked.
    assert.deepEqual(await readClaimableIds(), ["task-upstream"]);
    assert.deepEqual(await readAutoClaimIds(), ["task-upstream"]);

    // Start upstream -> upstream becomes active/leased; downstream remains blocked!
    const started = await f.command("node-one", {
      kind: "task-start",
      taskId: "task-upstream",
      executionId: "exe-upstream",
    });
    assert.equal(started.outcome, "applied", JSON.stringify(started));
    assert.deepEqual(await readClaimableIds(), []);
    assert.deepEqual(await readAutoClaimIds(), []);

    // Complete upstream (low-risk docs-task auto-completes to done on task-submit).
    const upstreamKey = upstream.packagePath.replace(/^harness\//u, "");
    mkdirSync(path.join(f.repo, "harness", upstreamKey, "artifacts"), { recursive: true });
    writeFileSync(
      path.join(f.repo, "harness", upstreamKey, "artifacts", "deliverable.md"),
      "# Upstream Deliverable\nDone.\n",
    );
    writeFileSync(
      path.join(f.repo, "harness", upstreamKey, "closeout.md"),
      "## Summary\nUpstream done.\n## Verification\nVerified.\n",
    );
    const synced = await f.host.run(
      "lease-repo",
      {
        kind: "doc-submit",
        paths: [`${upstreamKey}/artifacts/deliverable.md`, `${upstreamKey}/closeout.md`],
      },
      localAuth,
    );
    assert.equal(synced.outcome, "applied", JSON.stringify(synced));
    if (synced.opId) await waitForFleetPublication(f.host, "lease-repo", String(synced.opId), localAuth);
    const submitted = await f.command("node-one", {
      kind: "task-submit",
      taskId: "task-upstream",
      executionId: "exe-upstream",
    });
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));

    const upstreamShown = await f.host.run("lease-repo", { kind: "task-show", taskId: "task-upstream" }, localAuth);
    assert.equal(JSON.parse(String(upstreamShown.evidence)).task.status, "done");

    // Once upstream is done, downstream immediately unlocks; awaits remains blocked.
    assert.deepEqual(await readClaimableIds(), ["task-downstream"]);
    assert.deepEqual(await readAutoClaimIds(), ["task-downstream"]);

    // Retire awaits edge -> task-awaits unlocks as well.
    const graph = (await f.host.read(
      "lease-repo",
      "repo.triadic.relationGraph",
      { entity: "task/task-awaits" },
      localAuth,
    )) as {
      readonly edges: readonly {
        readonly relationId: string;
        readonly relationType: string;
        readonly workspaceRevision: number | null;
      }[];
    };
    const awaitsRow = graph.edges.find((edge) => edge.relationType === "awaits");
    assert.ok(awaitsRow, JSON.stringify(graph));
    const answered = await f.command("node-one", {
      kind: "relation-unrelate",
      relationId: awaitsRow.relationId,
      reason: "confirmed",
      expectedVersion: awaitsRow.workspaceRevision ?? 1,
    });
    assert.equal(answered.outcome, "applied", JSON.stringify(answered));

    assert.deepEqual([...(await readClaimableIds())].sort(), ["task-awaits", "task-downstream"]);
    assert.deepEqual([...(await readAutoClaimIds())].sort(), ["task-awaits", "task-downstream"]);
  },
);
