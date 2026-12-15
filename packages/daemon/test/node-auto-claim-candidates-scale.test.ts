// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  INITIAL_SETTINGS_V1,
  REPLAY_TASK_GRAPH,
  assignmentRationale,
  type DispatchLifecycleRead,
  type DispatchLifecycleView,
  type TaskClaimScope,
  type TaskLifecycleSnapshot,
  type TaskProjection,
  type TaskProjectionListQuery,
  type TaskProjectionListRead,
  type TaskV2,
} from "@harness-anything/kernel";
import { emptyTaskLifecycleSnapshot } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract";
import type { TaskRelationProjectionRow } from "@harness-anything/kernel/internal/ports/projection-contracts.ts";
import { createDaemonHostRepositoryApi } from "../src/daemon-host/daemon-host-repository-api.ts";
import { readNodeAutoClaimTaskBasisFromProjection } from "../src/daemon-host/node-auto-claim-basis.ts";
import type { DaemonHostApiContext } from "../src/daemon-host/daemon-host-context.ts";
import type { RepoCell, RepoCellAutoClaimAssignment, RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";
import { hostCodedError } from "../src/daemon-host/daemon-host-errors.ts";

const NOW = "2026-11-29T12:00:00.000Z";
const EXPIRES_FUTURE = "2026-11-30T12:00:00.000Z";
const EXPIRES_PAST = "2026-11-28T12:00:00.000Z";

function makeTask(
  taskId: string,
  options: {
    readonly status?: TaskV2["status"];
    readonly parentTaskId?: string | null;
    readonly taskClass?: TaskV2["taskClass"];
    readonly urgency?: "high" | "medium" | "low";
    readonly packageDisposition?: TaskV2["packageDisposition"];
  } = {},
): TaskV2 {
  return {
    schema: "task/v2",
    taskId,
    title: `Title ${taskId}`,
    taskClass: options.taskClass ?? "standard",
    status: options.status ?? "planned",
    graph: REPLAY_TASK_GRAPH,
    currentNode: "implementation",
    iteration: 1,
    createdBy: { principal: { personId: "person_owner" }, executor: null },
    completionGateIds: [],
    presetSnapshotDigest: null,
    pinned: false,
    packageDisposition: options.packageDisposition ?? "active",
    assignment: null,
    metadata: {
      ...(options.parentTaskId !== undefined ? { parentTaskId: options.parentTaskId } : {}),
      ...(options.urgency !== undefined ? { urgency: options.urgency } : {}),
    },
  };
}

function makeSnapshot(task: TaskV2, lease: TaskLifecycleSnapshot["lease"] = null): TaskLifecycleSnapshot {
  return {
    ...emptyTaskLifecycleSnapshot(),
    revision: 1,
    task,
    lease,
  };
}

function makeHeldLease(
  taskId: string,
  nodeId: string,
  phase: "held" | "released" = "held",
): NonNullable<TaskLifecycleSnapshot["lease"]> {
  return {
    schema: "lease/v1",
    taskId,
    executionId: `exec_${taskId}`,
    actor: { principal: { personId: "person_owner" }, executor: null },
    source: { kind: "node", nodeId },
    phase,
    expiresAt: EXPIRES_FUTURE,
    ttlMs: 86_400_000,
    version: 1,
  };
}

function makeAssignment(input: {
  readonly taskId: string;
  readonly targetRef: string;
  readonly assignedByPersonId: string | null;
  readonly expiresAt?: string;
  readonly workspaceRevision?: number;
}): RepoCellAutoClaimAssignment {
  return {
    relation: {
      relationId: `rel_${input.taskId}`,
      sourceRef: `task/${input.taskId}`,
      targetRef: input.targetRef,
      relationType: "assigned-to",
      direction: "directed",
      strength: "hard",
      origin: "explicit",
      state: "active",
      targetObservedVersion: null,
      rationale: assignmentRationale(input.expiresAt ?? EXPIRES_FUTURE),
      ownerRef: `task/${input.taskId}`,
      sourcePath: null,
      recordIndex: null,
      workspaceRevision: input.workspaceRevision ?? 42,
      relationRevision: input.workspaceRevision ?? 42,
      updatedAt: NOW,
      freshness: "current",
      currentTargetVersion: null,
    },
    assignedByPersonId: input.assignedByPersonId,
  };
}

function makeActiveLifecycleRow(input: {
  readonly index: number;
  readonly taskId: string | null;
  readonly capacity?: "reserved" | "held" | "released";
}): DispatchLifecycleView {
  return {
    attemptGroupId: `grp_${String(input.index).padStart(5, "0")}`,
    controlLeafDispatchId: `dsp_${String(input.index).padStart(5, "0")}`,
    phase: "running",
    attempt: {
      dispatchId: `dsp_${String(input.index).padStart(5, "0")}`,
      attemptGroupId: `grp_${String(input.index).padStart(5, "0")}`,
      attemptIndex: 0,
      runtimeSessionId: `ses_${input.index}`,
      instanceId: "inst-1",
      agentId: "neon",
      task: input.taskId ? { taskId: input.taskId, executionId: `exec_${input.taskId}` } : null,
      decision: null,
      process: { phase: "running", observedAt: NOW },
      outcome: null,
      fallback: null,
      stop: null,
    },
    policy: {
      capacity: input.capacity ?? "held",
      groupSettled: false,
      canHandoff: false,
      canSteer: false,
      blockerCode: null,
    },
  } as unknown as DispatchLifecycleView;
}

function buildAutoClaimScaleFixture(options: {
  readonly repoId?: string;
  readonly nodeId?: string;
  readonly personId?: string;
  readonly scope?: TaskClaimScope;
  readonly tasks: readonly {
    readonly task: TaskV2;
    readonly lease?: TaskLifecycleSnapshot["lease"];
    readonly createdAt?: string;
  }[];
  readonly assignments: readonly RepoCellAutoClaimAssignment[];
  readonly activeAttempts: readonly DispatchLifecycleView[];
  readonly repoTaskStartAllowed?: boolean;
  readonly allowedWorkIds?: ReadonlySet<string>;
  readonly personTeams?: Readonly<Record<string, readonly string[]>>;
  readonly relations?: readonly TaskRelationProjectionRow[];
}) {
  const repoId = options.repoId ?? "scale-repo";
  const nodeId = options.nodeId ?? "node-target";
  const personId = options.personId ?? "person_owner";
  const scope = options.scope ?? "node";
  const poll = {
    now: NOW,
    revision: 100,
    eligibility: undefined as number | undefined,
    readable: true,
    deviceUsageLimit: 0,
    bindingCalls: 0,
    repoTaskStartAllowed: options.repoTaskStartAllowed ?? true,
  };
  const allowedWorkIds = options.allowedWorkIds ?? new Set<string>();
  const personTeams = options.personTeams ?? {};

  const rowsById = new Map<string, ReturnType<TaskProjection["list"]>["rows"][number]>();
  for (const entry of options.tasks) {
    rowsById.set(entry.task.taskId, {
      taskId: entry.task.taskId,
      packagePath: `tasks/${entry.task.taskId}`,
      generation: "v1",
      workspaceRevision: 1,
      createdAt: entry.createdAt ?? NOW,
      updatedAt: NOW,
      snapshot: makeSnapshot(entry.task, entry.lease ?? null),
    });
  }
  const orderedRows = [...rowsById.values()].sort((a, b) => a.taskId.localeCompare(b.taskId));

  const counts = {
    settingsReads: 0,
    assignmentsReads: 0,
    tasksListReads: 0,
    runtimeContextReads: 0,
    dispatchLifecycleReads: 0,
    ancestryReads: 0,
    taskBasisReads: 0,
    projectionListReads: 0,
    projectionRowsHydrated: 0,
    relationBySourceReads: 0,
    taskStatusReads: 0,
    personTeamsCalls: new Map<string, number>(),
  };

  const provider = {
    policyRef: "test-policy@1",
    authority: "test-keycloak",
    deniedReasonCode: "authorization_denied",
    readPersonTeams: async (_token: string, targetPersonId: string) => {
      counts.personTeamsCalls.set(targetPersonId, (counts.personTeamsCalls.get(targetPersonId) ?? 0) + 1);
      return personTeams[targetPersonId] ?? [];
    },
    validateUserAccessToken: async () => true,
    authorize: async (input: {
      readonly resource: { readonly kind: string; readonly entityRef?: string };
      readonly resourceAncestors?: readonly { readonly entityRef?: string }[];
    }) => {
      if (input.resource.kind === "repository") {
        return poll.repoTaskStartAllowed
          ? { outcome: "allowed" as const, reasonCode: "granted" }
          : { outcome: "denied" as const, reasonCode: "authorization_denied" };
      }
      const ancestorAllowed = (input.resourceAncestors ?? []).some(
        (ancestor) => ancestor.entityRef !== undefined && allowedWorkIds.has(ancestor.entityRef.slice("task/".length)),
      );
      return ancestorAllowed
        ? { outcome: "allowed" as const, reasonCode: "granted" }
        : { outcome: "denied" as const, reasonCode: "authorization_denied" };
    },
    authorizePerson: async (input: {
      readonly resource: { readonly kind: string; readonly entityRef?: string };
      readonly resourceAncestors?: readonly { readonly entityRef?: string }[];
    }) => provider.authorize(input),
  };

  const centerAuthority = async () => ({
    provider,
    url: "https://keycloak.test",
    realm: "harness",
    clientId: "harness-center",
    accessToken: "center-token",
  });

  const binding: RepoCellBinding = {
    actor: { principal: { personId }, executor: null },
    source: { kind: "node", nodeId },
    identityAuthorization: {
      session: {
        provider: provider as unknown as NonNullable<
          NonNullable<RepoCellBinding["identityAuthorization"]>["session"]
        >["provider"],
        personId,
        accessToken: "user-token",
        url: "https://keycloak.test",
        realm: "harness",
        clientId: "harness-center",
      },
      center: centerAuthority as unknown as NonNullable<
        NonNullable<RepoCellBinding["identityAuthorization"]>["center"]
      >,
    },
  };

  const listFromProjection = (query: TaskProjectionListQuery = {}): TaskProjectionListRead => {
    counts.projectionListReads += 1;
    let rows = orderedRows;
    if (query.activePackagesOnly) rows = rows.filter((r) => r.snapshot.task?.packageDisposition === "active");
    if (query.taskIds !== undefined) {
      const requested = new Set(query.taskIds);
      rows = rows.filter((r) => requested.has(r.taskId));
    }
    if (query.leaseOnly) {
      rows = rows.filter((r) => r.snapshot.lease !== null && r.snapshot.lease.phase !== "released");
    }
    if (query.cursor !== undefined) {
      rows = rows.filter((r) => r.taskId > query.cursor!);
    }
    const limit = query.limit ?? null;
    const sliced = limit === null ? rows : rows.slice(0, limit);
    counts.projectionRowsHydrated += sliced.length;
    const nextCursor = limit !== null && rows.length > limit ? sliced.at(-1)!.taskId : null;
    return {
      status: "ready",
      rows: sliced,
      watermark: 100,
      sourceRevision: 100,
      warnings: [],
      ...(limit !== null ? { page: { limit, cursor: query.cursor ?? null, nextCursor } } : {}),
    };
  };

  const relations = options.relations ?? [];
  const projection = {
    readCut: () => ({ status: "ready" as const, watermark: 100, sourceRevision: 100 }),
    list: listFromProjection,
    readTaskRelationsBySources: (sourceRefs: readonly string[], relationType: string) => {
      counts.relationBySourceReads += 1;
      const requested = new Set(sourceRefs);
      return {
        status: "ready" as const,
        rows: relations.filter((edge) => edge.relationType === relationType && requested.has(edge.sourceRef)),
        watermark: 100,
        sourceRevision: 100,
      };
    },
    readTaskStatuses: (taskIds?: readonly string[]) => {
      counts.taskStatusReads += 1;
      const requested = taskIds ? new Set(taskIds) : null;
      return {
        status: "ready" as const,
        rows: orderedRows
          .filter((row) => requested === null || requested.has(row.taskId))
          .map((row) => ({ taskId: row.taskId, status: row.snapshot.task?.status ?? null })),
        watermark: 100,
        sourceRevision: 100,
      };
    },
  };

  const cell = {
    status: () => ({
      repoId,
      rootDir: "/tmp/scale-repo",
      mode: "local",
      state: "attached",
      generation: 1,
      queueDepth: 0,
      projectionReadable: poll.readable,
      ledgerRevision: poll.revision,
      pollEligibilityVersion: poll.eligibility,
      projectionWatermark: poll.revision,
    }),
    read: async (method: string, payload: Readonly<Record<string, unknown>> = {}) => {
      if (method === "repo.settings.read") {
        counts.settingsReads += 1;
        return {
          settings: {
            ...INITIAL_SETTINGS_V1,
            fleet: { ...INITIAL_SETTINGS_V1.fleet, claim: { scope } },
            runtime: { ...INITIAL_SETTINGS_V1.runtime, deviceUsageLimit: poll.deviceUsageLimit },
          },
        };
      }
      if (method === "repo.tasks.list") {
        counts.tasksListReads += 1;
        return listFromProjection({
          activePackagesOnly: payload.activePackagesOnly === true,
          limit: typeof payload.limit === "number" ? payload.limit : 500,
          ...(typeof payload.cursor === "string" ? { cursor: payload.cursor } : {}),
        });
      }
      if (method === "repo.tasks.runtimeContext.read") {
        counts.runtimeContextReads += 1;
        const row = rowsById.get(String(payload.taskId));
        return {
          status: "ready",
          snapshot: row?.snapshot ?? emptyTaskLifecycleSnapshot(),
        };
      }
      throw new Error(`Unexpected cell.read(${method})`);
    },
    readNodeAutoClaimAssignments: async () => {
      counts.assignmentsReads += 1;
      return options.assignments;
    },
    readNodeAutoClaimTaskBasis: async (query: Parameters<NonNullable<RepoCell["readNodeAutoClaimTaskBasis"]>>[0]) => {
      counts.taskBasisReads += 1;
      return readNodeAutoClaimTaskBasisFromProjection(projection, query);
    },
    readTaskAuthorizationAncestry: async (taskIds: readonly string[]) => {
      counts.ancestryReads += 1;
      const closure: { taskId: string; parentTaskId: string | null; taskClass: TaskV2["taskClass"] }[] = [];
      const visited = new Set<string>();
      const stack = [...taskIds];
      while (stack.length > 0) {
        const id = stack.pop()!;
        if (visited.has(id)) continue;
        visited.add(id);
        const task = rowsById.get(id)?.snapshot.task;
        if (!task) continue;
        const parentTaskId = task.metadata?.parentTaskId ?? null;
        closure.push({ taskId: task.taskId, parentTaskId, taskClass: task.taskClass });
        if (parentTaskId && !visited.has(parentTaskId)) stack.push(parentTaskId);
      }
      return closure;
    },
    readDispatchLifecycle: async (query: {
      readonly by: string;
      readonly cursor?: string;
      readonly limit?: number;
    }): Promise<DispatchLifecycleRead> => {
      counts.dispatchLifecycleReads += 1;
      if (query.by !== "active") throw new Error(`Unexpected lifecycle query ${query.by}`);
      const limit = query.limit ?? 100;
      const filtered = query.cursor
        ? options.activeAttempts.filter((row) => row.attemptGroupId > query.cursor!)
        : options.activeAttempts;
      const page = filtered.slice(0, limit);
      return {
        status: "ready",
        watermark: 100,
        sourceRevision: 100,
        rows: page,
        nextCursor: filtered.length > limit ? page.at(-1)!.attemptGroupId : null,
      };
    },
  } as unknown as RepoCell;

  const api = createDaemonHostRepositoryApi({
    cells: new Map([[repoId, cell]]),
    binding: async () => {
      poll.bindingCalls++;
      return binding;
    },
    now: () => poll.now,
    hostCodedError,
    authorizationCenter: centerAuthority,
  } as unknown as DaemonHostApiContext);

  const fleetAuth = {
    transportKind: "fleet-tls" as const,
    nodePrincipal: { nodeId, personId },
  };

  return { api, cell, counts, fleetAuth, repoId, listFromProjection, poll };
}

test("ratchet: readNodeAutoClaimCandidates never calls runtimeContext.read or full repo.tasks.list across 1,200 tasks and 250 active attempts", async () => {
  const tasks: { task: TaskV2; lease?: TaskLifecycleSnapshot["lease"] }[] = [];
  const activeAttempts: DispatchLifecycleView[] = [];
  const assignments: RepoCellAutoClaimAssignment[] = [];

  for (let i = 0; i < 1_200; i += 1) {
    const taskId = `task_${String(i).padStart(4, "0")}`;
    const isTargetHeld = i === 10 || i === 11;
    const isOtherHeld = i >= 12 && i < 200;
    const lease = isTargetHeld
      ? makeHeldLease(taskId, "node-target", "held")
      : isOtherHeld
        ? makeHeldLease(taskId, "node-other", "held")
        : null;
    tasks.push({
      task: makeTask(taskId, { status: lease ? "active" : "planned" }),
      lease,
    });
  }
  for (let i = 0; i < 250; i += 1) {
    activeAttempts.push(
      makeActiveLifecycleRow({
        index: i,
        taskId: i < 240 ? `task_${String(i).padStart(4, "0")}` : null,
        capacity: i === 11 ? "released" : "held",
      }),
    );
  }
  for (let i = 500; i < 510; i += 1) {
    assignments.push(
      makeAssignment({
        taskId: `task_${String(i).padStart(4, "0")}`,
        targetRef: "node/node-target",
        assignedByPersonId: "person_ceo",
        workspaceRevision: 100 + i,
      }),
    );
  }

  const fixture = buildAutoClaimScaleFixture({
    tasks,
    assignments,
    activeAttempts,
    personTeams: { person_ceo: ["team-exec"], person_owner: ["team-eng"] },
  });

  const result = await fixture.api.readNodeAutoClaimCandidates(fixture.repoId, fixture.fleetAuth);
  assert.equal(result.schema, "node-auto-claim-candidates/v2");
  assert.equal(result.candidates.length, 10);
  assert.deepEqual(
    result.candidates.map((c) => c.taskId),
    Array.from({ length: 10 }, (_, idx) => `task_${String(500 + idx).padStart(4, "0")}`),
  );
  assert.deepEqual(result.candidates[0]?.autoAssignment?.assignedByTeamIds, ["team-exec"]);
  // task_0010 has held lease on node-target + non-released active attempt;
  // task_0011 has capacity="released" so it must be excluded;
  // task_0012..task_0199 belong to node-other so they must be excluded.
  assert.deepEqual(result.activeTaskIds, ["task_0010"]);

  // Anti-regression ratchets: O(1) reads, zero runtimeContext.read, zero full repo.tasks.list, deduplicated readPersonTeams.
  assert.equal(fixture.counts.runtimeContextReads, 0, "must never issue N+1 repo.tasks.runtimeContext.read");
  assert.equal(fixture.counts.tasksListReads, 0, "must never full-scan repo.tasks.list");
  assert.equal(fixture.counts.taskBasisReads, 1, "must issue exactly one batched basis IPC read");
  assert.equal(
    fixture.counts.projectionListReads,
    2,
    "must issue O(1) projection.list reads (1 candidates + 1 leases)",
  );
  assert.equal(
    fixture.counts.personTeamsCalls.get("person_ceo"),
    1,
    "readPersonTeams must be deduplicated per assignedByPersonId",
  );
});

test("ratchet: O(1) projection read count stays constant when scaling from 50 to 1,500 tasks", async () => {
  const runAtScale = async (taskCount: number) => {
    const tasks = Array.from({ length: taskCount }, (_, i) => {
      const taskId = `task_${String(i).padStart(4, "0")}`;
      const lease = i === 0 ? makeHeldLease(taskId, "node-target", "held") : null;
      return { task: makeTask(taskId, { status: lease ? "active" : "planned" }), lease };
    });
    const assignments = [
      makeAssignment({
        taskId: `task_${String(taskCount - 1).padStart(4, "0")}`,
        targetRef: "node/node-target",
        assignedByPersonId: "person_ceo",
      }),
    ];
    const activeAttempts = Array.from({ length: Math.min(taskCount, 100) }, (_, i) =>
      makeActiveLifecycleRow({ index: i, taskId: `task_${String(i).padStart(4, "0")}` }),
    );
    const fixture = buildAutoClaimScaleFixture({
      tasks,
      assignments,
      activeAttempts,
      personTeams: { person_ceo: ["team-exec"] },
    });
    const result = await fixture.api.readNodeAutoClaimCandidates(fixture.repoId, fixture.fleetAuth);
    return { result, counts: fixture.counts };
  };

  const small = await runAtScale(50);
  const large = await runAtScale(1_500);
  assert.deepEqual(
    small.result.candidates.map((c) => c.taskId),
    ["task_0049"],
  );
  assert.deepEqual(
    large.result.candidates.map((c) => c.taskId),
    ["task_1499"],
  );
  assert.deepEqual(small.result.activeTaskIds, ["task_0000"]);
  assert.deepEqual(large.result.activeTaskIds, ["task_0000"]);

  assert.equal(small.counts.runtimeContextReads, 0);
  assert.equal(large.counts.runtimeContextReads, 0);
  assert.equal(large.counts.taskBasisReads, small.counts.taskBasisReads);
  assert.equal(large.counts.projectionListReads, small.counts.projectionListReads);
  assert.equal(large.counts.projectionRowsHydrated, small.counts.projectionRowsHydrated);
  assert.equal(large.counts.relationBySourceReads, small.counts.relationBySourceReads);
  assert.equal(large.counts.taskStatusReads, small.counts.taskStatusReads);
  assert.equal(small.counts.taskStatusReads, 0, "tasks without depends-on edges skip readTaskStatuses");
});

test("ratchet: empty or unmatched assignments short-circuit task scans and skip dispatch lifecycle when node holds no leases", async () => {
  const tasks = Array.from({ length: 1_200 }, (_, i) => ({
    task: makeTask(`task_${String(i).padStart(4, "0")}`),
    lease: i < 100 ? makeHeldLease(`task_${String(i).padStart(4, "0")}`, "node-other", "held") : null,
  }));
  const activeAttempts = Array.from({ length: 100 }, (_, i) =>
    makeActiveLifecycleRow({ index: i, taskId: `task_${String(i).padStart(4, "0")}` }),
  );

  // Case A: zero assignments at all
  const emptyFixture = buildAutoClaimScaleFixture({ tasks, assignments: [], activeAttempts });
  const emptyResult = await emptyFixture.api.readNodeAutoClaimCandidates(emptyFixture.repoId, emptyFixture.fleetAuth);
  assert.deepEqual(emptyResult, { schema: "node-auto-claim-candidates/v2", candidates: [], activeTaskIds: [] });
  assert.equal(emptyFixture.counts.taskBasisReads, 0);
  assert.equal(emptyFixture.counts.runtimeContextReads, 0);
  assert.equal(emptyFixture.counts.tasksListReads, 0);
  assert.equal(emptyFixture.counts.dispatchLifecycleReads, 0);
  assert.equal(emptyFixture.counts.relationBySourceReads, 0);
  assert.equal(emptyFixture.counts.taskStatusReads, 0);
  assert.equal(emptyFixture.counts.personTeamsCalls.size, 0);

  // Case B: assignments exist, but only for another node under scope="node"
  const otherAssignments = Array.from({ length: 20 }, (_, i) =>
    makeAssignment({
      taskId: `task_${String(300 + i).padStart(4, "0")}`,
      targetRef: "node/node-other",
      assignedByPersonId: "person_ceo",
    }),
  );
  const unmatchedFixture = buildAutoClaimScaleFixture({ tasks, assignments: otherAssignments, activeAttempts });
  const unmatchedResult = await unmatchedFixture.api.readNodeAutoClaimCandidates(
    unmatchedFixture.repoId,
    unmatchedFixture.fleetAuth,
  );
  assert.deepEqual(unmatchedResult, { schema: "node-auto-claim-candidates/v2", candidates: [], activeTaskIds: [] });
  assert.equal(unmatchedFixture.counts.taskBasisReads, 0);
  assert.equal(unmatchedFixture.counts.runtimeContextReads, 0);
  assert.equal(unmatchedFixture.counts.tasksListReads, 0);
  assert.equal(unmatchedFixture.counts.dispatchLifecycleReads, 0);
  assert.equal(unmatchedFixture.counts.relationBySourceReads, 0);
  assert.equal(unmatchedFixture.counts.taskStatusReads, 0);
  assert.equal(unmatchedFixture.counts.personTeamsCalls.size, 0);
});

test("ratchet: work-scoped task-start uses single batched ancestry read instead of N+1 runtimeContext.read", async () => {
  const workAllowed = makeTask("work_allowed", { taskClass: "work" });
  const workDenied = makeTask("work_denied", { taskClass: "work" });
  const tasks: { task: TaskV2 }[] = [{ task: workAllowed }, { task: workDenied }];
  const assignments: RepoCellAutoClaimAssignment[] = [];

  for (let i = 0; i < 600; i += 1) {
    const taskId = `task_${String(i).padStart(4, "0")}`;
    const parentTaskId = i < 15 ? "work_allowed" : i < 25 ? "work_denied" : null;
    tasks.push({ task: makeTask(taskId, { parentTaskId }) });
    if (i < 25) {
      assignments.push(
        makeAssignment({
          taskId,
          targetRef: "node/node-target",
          assignedByPersonId: "person_ceo",
        }),
      );
    }
  }

  const fixture = buildAutoClaimScaleFixture({
    tasks,
    assignments,
    activeAttempts: [],
    repoTaskStartAllowed: false,
    allowedWorkIds: new Set(["work_allowed"]),
    personTeams: { person_ceo: ["team-exec"] },
  });

  const result = await fixture.api.readNodeAutoClaimCandidates(fixture.repoId, fixture.fleetAuth);
  assert.equal(result.candidates.length, 15);
  assert.deepEqual(
    result.candidates.map((c) => c.taskId),
    Array.from({ length: 15 }, (_, idx) => `task_${String(idx).padStart(4, "0")}`),
  );
  assert.equal(fixture.counts.runtimeContextReads, 0, "work-scoped auth must not call runtimeContext.read");
  assert.equal(fixture.counts.tasksListReads, 0, "work-scoped auth must not full-scan repo.tasks.list");
  assert.equal(fixture.counts.ancestryReads, 1, "work-scoped auth must batch ancestry into a single IPC call");
});

test("preserves expired assignment filtering across scopes without losing startable/reserved semantics", async () => {
  const tasks = [
    { task: makeTask("task_node_live") },
    { task: makeTask("task_node_expired") },
    { task: makeTask("task_person_live") },
    { task: makeTask("task_team_live") },
  ];
  const assignments = [
    makeAssignment({ taskId: "task_node_live", targetRef: "node/node-target", assignedByPersonId: "person_a" }),
    makeAssignment({
      taskId: "task_node_expired",
      targetRef: "node/node-target",
      assignedByPersonId: "person_a",
      expiresAt: EXPIRES_PAST,
    }),
    makeAssignment({ taskId: "task_person_live", targetRef: "person/person_owner", assignedByPersonId: "person_a" }),
    makeAssignment({ taskId: "task_team_live", targetRef: "team/team-eng", assignedByPersonId: "person_a" }),
  ];

  const nodeScope = buildAutoClaimScaleFixture({
    scope: "node",
    tasks,
    assignments,
    activeAttempts: [],
    personTeams: { person_owner: ["team-eng"], person_a: ["team-lead"] },
  });
  assert.deepEqual(
    (await nodeScope.api.readNodeAutoClaimCandidates(nodeScope.repoId, nodeScope.fleetAuth)).candidates.map(
      (c) => c.taskId,
    ),
    ["task_node_live"],
  );

  const reservedScope = buildAutoClaimScaleFixture({
    scope: "reserved",
    tasks,
    assignments,
    activeAttempts: [],
    personTeams: { person_owner: ["team-eng"], person_a: ["team-lead"] },
  });
  assert.deepEqual(
    (await reservedScope.api.readNodeAutoClaimCandidates(reservedScope.repoId, reservedScope.fleetAuth)).candidates.map(
      (c) => c.taskId,
    ),
    ["task_node_live", "task_person_live", "task_team_live"],
  );

  const startableScope = buildAutoClaimScaleFixture({
    scope: "startable",
    tasks,
    assignments,
    activeAttempts: [],
    personTeams: { person_owner: ["team-eng"], person_a: ["team-lead"] },
  });
  assert.deepEqual(
    (
      await startableScope.api.readNodeAutoClaimCandidates(startableScope.repoId, startableScope.fleetAuth)
    ).candidates.map((c) => c.taskId),
    ["task_node_live", "task_person_live", "task_team_live", "task_node_expired"],
  );
});

test("deduplicates repeated active attempts for the same held task and surfaces projection_pending on pending candidate cut", async () => {
  const tasks = [
    { task: makeTask("task_dup", { status: "active" }), lease: makeHeldLease("task_dup", "node-target", "held") },
    { task: makeTask("task_cand") },
  ];
  const activeAttempts = [
    makeActiveLifecycleRow({ index: 1, taskId: "task_dup", capacity: "held" }),
    makeActiveLifecycleRow({ index: 2, taskId: "task_dup", capacity: "reserved" }),
  ];
  const assignments = [
    makeAssignment({ taskId: "task_cand", targetRef: "node/node-target", assignedByPersonId: "person_a" }),
  ];
  const fixture = buildAutoClaimScaleFixture({
    tasks,
    assignments,
    activeAttempts,
    personTeams: { person_a: [] },
  });
  const result = await fixture.api.readNodeAutoClaimCandidates(fixture.repoId, fixture.fleetAuth);
  assert.deepEqual(result.activeTaskIds, ["task_dup"]);
  assert.deepEqual(
    result.candidates.map((c) => c.taskId),
    ["task_cand"],
  );

  // Pending candidate projection must fail closed with projection_pending
  const pendingProjection = {
    readCut: () => ({ status: "pending" as const, watermark: 1, sourceRevision: 2 }),
    list: () => ({ status: "pending" as const, rows: [], watermark: 1, sourceRevision: 2, warnings: [] }),
  };
  const pendingBasis = readNodeAutoClaimTaskBasisFromProjection(pendingProjection, {
    repoId: "scale-repo",
    nodeId: "node-target",
    candidateTaskIds: ["task_cand"],
  });
  assert.equal(pendingBasis.candidates.status, "pending");
  assert.deepEqual(pendingBasis.heldTaskIds, []);
  assert.deepEqual(pendingBasis.parkedActiveTaskIds, []);
});

test("excludes active executions parked by stopped or cancelled implementation dispatches from auto-claim candidates", async () => {
  const stoppedTask = makeTask("task_parked_stopped", { status: "active" }),
    cancelledTask = makeTask("task_parked_cancelled", { status: "active" }),
    freshActiveTask = makeTask("task_active_no_dispatch", { status: "active" }),
    plannedTask = makeTask("task_planned", { status: "planned" });
  const withExecution = (task: TaskV2, executionId: string): TaskLifecycleSnapshot => ({
    ...makeSnapshot(task, null),
    executions: [
      {
        schema: "execution/v1",
        executionId,
        taskId: task.taskId,
        nodeId: "implementation",
        iteration: 1,
        state: "active",
        actor: { principal: { personId: "person_owner" }, executor: null },
        claimedAt: NOW,
        submittedAt: null,
        closedAt: null,
        submission: null,
        gateRuns: [],
      },
    ],
  });
  const rows = [
    {
      taskId: stoppedTask.taskId,
      packagePath: `tasks/${stoppedTask.taskId}`,
      generation: "v1" as const,
      workspaceRevision: 1,
      createdAt: NOW,
      updatedAt: NOW,
      snapshot: withExecution(stoppedTask, "exe_stopped"),
    },
    {
      taskId: cancelledTask.taskId,
      packagePath: `tasks/${cancelledTask.taskId}`,
      generation: "v1" as const,
      workspaceRevision: 1,
      createdAt: NOW,
      updatedAt: NOW,
      snapshot: withExecution(cancelledTask, "exe_cancelled"),
    },
    {
      taskId: freshActiveTask.taskId,
      packagePath: `tasks/${freshActiveTask.taskId}`,
      generation: "v1" as const,
      workspaceRevision: 1,
      createdAt: NOW,
      updatedAt: NOW,
      snapshot: withExecution(freshActiveTask, "exe_fresh_active"),
    },
    {
      taskId: plannedTask.taskId,
      packagePath: `tasks/${plannedTask.taskId}`,
      generation: "v1" as const,
      workspaceRevision: 1,
      createdAt: NOW,
      updatedAt: NOW,
      snapshot: makeSnapshot(plannedTask, null),
    },
  ];
  const dispatches = new Map([
    [
      `${stoppedTask.taskId}:exe_stopped`,
      [
        {
          event: { payload: { dispatchId: "dsp_stopped", runtimeSessionId: "ses_stopped", role: "worker" } },
          outcome: "stopped" as const,
        },
      ],
    ],
    [
      `${cancelledTask.taskId}:exe_cancelled`,
      [
        {
          event: { payload: { dispatchId: "dsp_cancelled", runtimeSessionId: "ses_cancelled", role: "worker" } },
          outcome: null,
        },
      ],
    ],
  ]);
  const projection = {
    readCut: () => ({ status: "ready" as const, watermark: 100, sourceRevision: 100 }),
    list: (query?: TaskProjectionListQuery) => {
      if (query?.leaseOnly) {
        return { status: "ready" as const, rows: [], watermark: 100, sourceRevision: 100, warnings: [] };
      }
      const requested = new Set(query?.taskIds ?? []);
      return {
        status: "ready" as const,
        rows: rows.filter((row) => requested.has(row.taskId)),
        watermark: 100,
        sourceRevision: 100,
        warnings: [],
      };
    },
    readRuntimeDispatchesByTaskExecution: (taskId: string, executionId: string) =>
      dispatches.get(`${taskId}:${executionId}`) ?? [],
    readRuntimeSession: (sessionId: string) =>
      sessionId === "ses_cancelled" ? { outcome: "cancelled" as const } : null,
  };

  const basis = readNodeAutoClaimTaskBasisFromProjection(projection as never, {
    repoId: "scale-repo",
    nodeId: "node-target",
    candidateTaskIds: rows.map((row) => row.taskId),
  });
  assert.deepEqual(basis.parkedActiveTaskIds.toSorted(), [cancelledTask.taskId, stoppedTask.taskId].toSorted());

  // Wire through readNodeAutoClaimCandidates to verify both negative and positive controls end-to-end.
  const assignments = rows.map((row) =>
    makeAssignment({ taskId: row.taskId, targetRef: "node/node-target", assignedByPersonId: "person_owner" }),
  );
  const baseFixture = buildAutoClaimScaleFixture({
    tasks: [],
    assignments,
    activeAttempts: [],
    personTeams: { person_owner: [] },
  });
  const customCell = {
    ...baseFixture.cell,
    readNodeAutoClaimTaskBasis: async (query: Parameters<NonNullable<RepoCell["readNodeAutoClaimTaskBasis"]>>[0]) =>
      readNodeAutoClaimTaskBasisFromProjection(projection as never, query),
  } as unknown as RepoCell;
  const result = await createDaemonHostRepositoryApi({
    cells: new Map([[baseFixture.repoId, customCell]]),
    binding: async () =>
      ({
        actor: { principal: { personId: "person_owner" }, executor: null },
        source: { kind: "node", nodeId: "node-target" },
        identityAuthorization: {
          session: {
            provider: {
              policyRef: "test-policy@1",
              authority: "test-keycloak",
              deniedReasonCode: "authorization_denied",
              readPersonTeams: async () => [],
              validateUserAccessToken: async () => true,
              authorize: async () => ({ outcome: "allowed", reasonCode: "granted" }),
              authorizePerson: async () => ({ outcome: "allowed", reasonCode: "granted" }),
            },
            personId: "person_owner",
            accessToken: "user-token",
            url: "https://keycloak.test",
            realm: "harness",
            clientId: "harness-center",
          },
          center: async () => ({
            provider: {
              policyRef: "test-policy@1",
              authority: "test-keycloak",
              deniedReasonCode: "authorization_denied",
              readPersonTeams: async () => [],
              validateUserAccessToken: async () => true,
              authorize: async () => ({ outcome: "allowed", reasonCode: "granted" }),
              authorizePerson: async () => ({ outcome: "allowed", reasonCode: "granted" }),
            },
            url: "https://keycloak.test",
            realm: "harness",
            clientId: "harness-center",
            accessToken: "center-token",
          }),
        },
      }) as never,
    now: () => NOW,
    hostCodedError,
  } as unknown as DaemonHostApiContext).readNodeAutoClaimCandidates(baseFixture.repoId, baseFixture.fleetAuth);
  assert.deepEqual(
    result.candidates.map((candidate) => candidate.taskId),
    [freshActiveTask.taskId, plannedTask.taskId],
  );
});

function makeRelationRow(
  overrides: Partial<TaskRelationProjectionRow> &
    Pick<TaskRelationProjectionRow, "relationId" | "sourceRef" | "targetRef" | "relationType">,
): TaskRelationProjectionRow {
  return {
    workspaceRevision: 1,
    direction: "directed",
    strength: "strong",
    origin: "declared",
    state: "active",
    targetObservedVersion: null,
    currentTargetVersion: null,
    freshness: "current",
    rationale: "test relation",
    ownerRef: overrides.sourceRef,
    sourcePath: "harness/relations.json",
    recordIndex: 0,
    ...overrides,
  };
}

test("excludes depends-on and awaits blocked tasks from auto-claim candidates and unlocks when upstream reaches done", async () => {
  const upstreamPlanned = makeTask("task_up_planned", { status: "planned" });
  const upstreamActive = makeTask("task_up_active", { status: "active" });
  const upstreamReview = makeTask("task_up_review", { status: "in_review" });
  const upstreamDone = makeTask("task_up_done", { status: "done" });

  const tasks = [
    { task: upstreamPlanned },
    { task: upstreamActive },
    { task: upstreamReview },
    { task: upstreamDone },
    { task: makeTask("task_down_from_planned", { status: "planned" }) },
    { task: makeTask("task_down_from_active", { status: "planned" }) },
    { task: makeTask("task_down_from_review", { status: "planned" }) },
    { task: makeTask("task_down_from_done", { status: "planned" }) },
    { task: makeTask("task_awaits_active", { status: "planned" }) },
    { task: makeTask("task_awaits_retired", { status: "planned" }) },
    { task: makeTask("task_independent", { status: "planned" }) },
  ];

  const candidateIds = [
    "task_down_from_planned",
    "task_down_from_active",
    "task_down_from_review",
    "task_down_from_done",
    "task_awaits_active",
    "task_awaits_retired",
    "task_independent",
  ];
  const assignments = candidateIds.map((taskId) =>
    makeAssignment({ taskId, targetRef: "node/node-target", assignedByPersonId: "person_owner" }),
  );
  const relations: TaskRelationProjectionRow[] = [
    makeRelationRow({
      relationId: "rel_planned",
      sourceRef: "task/task_down_from_planned",
      targetRef: "task/task_up_planned",
      relationType: "depends-on",
    }),
    makeRelationRow({
      relationId: "rel_active",
      sourceRef: "task/task_down_from_active",
      targetRef: "task/task_up_active",
      relationType: "depends-on",
    }),
    makeRelationRow({
      relationId: "rel_review",
      sourceRef: "task/task_down_from_review",
      targetRef: "task/task_up_review",
      relationType: "depends-on",
    }),
    makeRelationRow({
      relationId: "rel_done",
      sourceRef: "task/task_down_from_done",
      targetRef: "task/task_up_done",
      relationType: "depends-on",
    }),
    makeRelationRow({
      relationId: "rel_awaits_active",
      sourceRef: "task/task_awaits_active",
      targetRef: "person/person_owner",
      relationType: "awaits",
      rationale: "acceptance: wait for owner",
    }),
    makeRelationRow({
      relationId: "rel_awaits_retired",
      sourceRef: "task/task_awaits_retired",
      targetRef: "person/person_owner",
      relationType: "awaits",
      state: "retired",
      rationale: "acceptance: answered",
    }),
  ];

  const fixture = buildAutoClaimScaleFixture({
    tasks,
    assignments,
    activeAttempts: [],
    relations,
  });
  const result = await fixture.api.readNodeAutoClaimCandidates(fixture.repoId, fixture.fleetAuth);
  assert.deepEqual(
    result.candidates.map((c) => c.taskId),
    ["task_awaits_retired", "task_down_from_done", "task_independent"],
  );
  assert.equal(fixture.counts.relationBySourceReads, 2, "one depends-on batch + one awaits batch");
  assert.equal(fixture.counts.taskStatusReads, 1, "one batched readTaskStatuses for target tasks");

  // Pending relation projection fails closed so blocked tasks are never auto-claimed prematurely.
  const pendingRelationsBasis = readNodeAutoClaimTaskBasisFromProjection(
    {
      readCut: () => ({ status: "ready", watermark: 100, sourceRevision: 100 }),
      list: fixture.listFromProjection,
      readTaskRelationsBySources: () => ({ status: "pending", rows: [], watermark: 100, sourceRevision: 100 }),
      readTaskStatuses: () => ({ status: "ready", rows: [], watermark: 100, sourceRevision: 100 }),
    },
    { repoId: fixture.repoId, nodeId: "node-target", candidateTaskIds: ["task_independent"] },
  );
  assert.deepEqual(pendingRelationsBasis.blockedTaskIds, ["task_independent"]);
});

test("auto-claim hits at 10s after binding, rejects a changed owner and discards empty results on commit", async () => {
  const assignments: RepoCellAutoClaimAssignment[] &
    import("../src/daemon-host/node-auto-claim.ts").AutoClaimAssignments = [];
  assignments.poll = {
    revision: 100,
    heldAttempts: ["occupied", "occupied", "done"].map((taskId) => ({
      attempt: { task: { taskId } },
      policy: { capacity: taskId === "done" ? "released" : "held" },
    })),
  };
  const { api, repoId, poll, counts, fleetAuth } = buildAutoClaimScaleFixture({
    tasks: [{ task: makeTask("task_first") }],
    assignments,
    activeAttempts: [],
  });
  const read = () => api.readNodeAutoClaimCandidates(repoId, fleetAuth);
  const first = await read();
  assert.deepEqual(first.candidates, []);
  assert.deepEqual(first.activeTaskIds, ["occupied"]);
  poll.now = "2026-11-29T12:00:10.001Z";
  assert.deepEqual(await read(), first);
  assert.equal(poll.bindingCalls, 2);
  assert.deepEqual([counts.settingsReads, counts.assignmentsReads, counts.taskBasisReads], [1, 1, 0]);
  for (const auth of [
    { ...fleetAuth, transportKind: "unix-socket" as const },
    { ...fleetAuth, nodePrincipal: undefined },
    { ...fleetAuth, nodePrincipal: { ...fleetAuth.nodePrincipal, personId: "person_wrong" } },
    { ...fleetAuth, nodePrincipal: { ...fleetAuth.nodePrincipal, nodeId: "node-other" } },
  ]) {
    await assert.rejects(api.readNodeAutoClaimCandidates(repoId, auth), { code: "authentication_required" });
  }
  assignments.push(makeAssignment({ taskId: "task_first", targetRef: "node/node-target", assignedByPersonId: null }));
  poll.revision++;
  assert.equal((await read()).candidates[0]?.taskId, "task_first");
  assert.deepEqual([counts.settingsReads, counts.assignmentsReads, counts.taskBasisReads], [2, 2, 1]);
});

test("an empty poll rechecks occupied slots at lease expiry without a separate settings request", async () => {
  const assignments: import("../src/daemon-host/node-auto-claim.ts").AutoClaimAssignments = [];
  const expiry = "2026-11-29T12:00:10.000Z";
  assignments.poll = {
    revision: 100,
    settings: INITIAL_SETTINGS_V1,
    heldAttempts: [{ attempt: { task: { taskId: "occupied" } }, policy: { capacity: "held" } }],
    leaseExpiresAtMs: Date.parse(expiry),
  };
  const { api, repoId, poll, counts, fleetAuth } = buildAutoClaimScaleFixture({
    tasks: [],
    assignments,
    activeAttempts: [],
  });
  const read = async () => (await api.readNodeAutoClaimCandidates(repoId, fleetAuth)).activeTaskIds;
  poll.eligibility = 1;
  assert.deepEqual(await read(), ["occupied"]);
  poll.revision++;
  poll.now = "2026-11-29T12:00:09.999Z";
  assert.deepEqual(await read(), ["occupied"]);
  assert.equal(counts.assignmentsReads, 1);
  assignments.poll = { revision: 101, settings: INITIAL_SETTINGS_V1, heldAttempts: [] };
  poll.now = expiry;
  assert.deepEqual(await read(), []);
  assert.deepEqual([counts.settingsReads, counts.assignmentsReads, counts.taskBasisReads], [0, 2, 0]);
});

test("auto-claim expires at the first assignment boundary and re-evaluates live permissions on hits", async () => {
  const expiry = "2026-11-29T12:00:20.000Z";
  const { api, repoId, poll, counts, fleetAuth } = buildAutoClaimScaleFixture({
    tasks: [{ task: makeTask("task_a") }, { task: makeTask("task_b") }],
    assignments: ["task_a", "task_b"].map((taskId) =>
      makeAssignment({
        taskId,
        targetRef: "node/node-target",
        assignedByPersonId: null,
        expiresAt: taskId === "task_b" ? expiry : EXPIRES_FUTURE,
      }),
    ),
    activeAttempts: [],
  });
  const read = () => api.readNodeAutoClaimCandidates(repoId, fleetAuth);
  poll.eligibility = 1;
  assert.equal((await read()).candidates.length, 2);
  poll.revision++;
  poll.now = "2026-11-29T12:00:19.999Z";
  assert.equal((await read()).candidates.length, 2);
  poll.repoTaskStartAllowed = false;
  await assert.rejects(read(), { code: "authorization_denied" });
  assert.deepEqual([counts.settingsReads, counts.assignmentsReads, counts.taskBasisReads], [1, 1, 1]);
  poll.repoTaskStartAllowed = true;
  poll.now = expiry;
  assert.deepEqual(
    (await read()).candidates.map(({ taskId }) => taskId),
    ["task_a"],
  );
  assert.deepEqual([counts.settingsReads, counts.assignmentsReads, counts.taskBasisReads], [2, 2, 2]);
});

test("auto-claim reopens an empty startable selection at expiry and bypasses spend-limited and unreadable cuts", async () => {
  const expiry = "2026-11-29T12:00:12.000Z";
  const { api, repoId, poll, counts, fleetAuth } = buildAutoClaimScaleFixture({
    scope: "startable",
    tasks: [{ task: makeTask("task_a") }],
    assignments: [
      makeAssignment({ taskId: "task_a", targetRef: "node/other", expiresAt: expiry, assignedByPersonId: null }),
    ],
    activeAttempts: [],
  });
  const read = () => api.readNodeAutoClaimCandidates(repoId, fleetAuth);
  assert.deepEqual((await read()).candidates, []);
  assert.equal(counts.taskBasisReads, 0);
  poll.now = expiry;
  assert.equal((await read()).candidates.length, 1);
  poll.revision++;
  poll.deviceUsageLimit = 100;
  await read();
  await read();
  assert.equal(counts.taskBasisReads, 3);
  poll.deviceUsageLimit = 0;
  poll.readable = false;
  await read();
  await read();
  assert.equal(counts.taskBasisReads, 5);
});
