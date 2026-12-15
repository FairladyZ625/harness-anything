// harness-test-tier: fast
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import type { TaskProjection } from "@harness-anything/kernel";
import { stackOn, stackSnapshot } from "./stacked-dispatch.fixtures.ts";
import { assertTaskDispatchPrerequisites } from "../src/daemon-host/task-dispatch-admission.ts";
import {
  actionForDaemonMethod,
  commandClassForAction,
  daemonActionRoutes,
  parseDaemonRpcParams,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { policyActionForTarget } from "../src/daemon-host/repo-cell-authorization.ts";
import { task } from "../src/daemon-host/protocol/daemon-protocol-validate-entities.ts";

const edge = (sourceRef: string, targetRef: string, relationType: "derives" | "depends-on") => ({
  relationId: `rel-${relationType}`,
  workspaceRevision: 1,
  sourceRef,
  targetRef,
  relationType,
  direction: "directed" as const,
  strength: "strong" as const,
  origin: "declared" as const,
  state: "active" as const,
  targetObservedVersion: null,
  currentTargetVersion: null,
  freshness: "current" as const,
  rationale: "fixture",
  ownerRef: sourceRef,
  sourcePath: "fixture",
  recordIndex: 0,
});

function projection(
  decisionState: string,
  dependencyStatus: string,
  dependencyFreshness: "current" | "suspect" = "current",
  options: {
    readonly decisionMissing?: boolean;
    readonly dependencyCycle?: boolean;
    readonly derivesFreshness?: "current" | "suspect";
    readonly pending?: boolean;
  } = {},
): TaskProjection {
  const dependencyRows = [
    { ...edge("task/task_work", "task/task_base", "depends-on"), freshness: dependencyFreshness },
    ...(options.dependencyCycle ? [edge("task/task_base", "task/task_work", "depends-on")] : []),
  ];
  return {
    read: (id: string) => ({
      status: "ready",
      watermark: 1,
      sourceRevision: 1,
      snapshot: stackSnapshot(id, id === "task_base" ? dependencyStatus : "active"),
    }),
    readTaskRelationsByTargets: () => ({
      status: "ready",
      rows: [
        {
          ...edge("decision/dec_gate/CH1", "task/task_work", "derives"),
          freshness: options.derivesFreshness ?? "current",
        },
      ],
      watermark: 1,
      sourceRevision: 1,
    }),
    readTaskDependencyClosure: () => ({
      status: options.pending ? "pending" : "ready",
      rows: dependencyRows,
      watermark: 1,
      sourceRevision: 1,
    }),
    readDecisions: () => ({
      status: "ready",
      decisions: options.decisionMissing ? [] : [{ decisionId: "dec_gate", state: decisionState }],
      watermark: 1,
      sourceRevision: 1,
    }),
    readTaskStatuses: () => ({
      status: "ready",
      rows: [
        { taskId: "task_work", status: "active" },
        { taskId: "task_base", status: dependencyStatus },
      ],
      watermark: 1,
      sourceRevision: 1,
    }),
  } as unknown as TaskProjection;
}

test("task dispatch reports proposed decisions and unfinished dependencies", () => {
  assert.throws(
    () => assertTaskDispatchPrerequisites(projection("proposed", "active"), "task_work"),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "task_dispatch_prerequisite_unmet" &&
      /ha decision accept dec_gate; task_base \(active\)/u.test(error.message),
  );
});

test("task dispatch remains admissible after both prerequisites resolve", () => {
  assert.doesNotThrow(() => assertTaskDispatchPrerequisites(projection("accepted", "done"), "task_work"));
});

test("task dispatch refuses a suspect strong dependency instead of treating done as resolved", () => {
  assert.throws(
    () => assertTaskDispatchPrerequisites(projection("accepted", "done", "suspect"), "task_work"),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "task_dispatch_prerequisite_unmet" &&
      /suspect/u.test(error.message),
  );
});

test("task dispatch refuses dependency cycles even when every task is done", () => {
  assert.throws(
    () =>
      assertTaskDispatchPrerequisites(
        projection("accepted", "done", "current", { dependencyCycle: true }),
        "task_work",
      ),
    /cycle/u,
  );
});

test("task dispatch refuses missing decisions and a pending projection cut", () => {
  assert.throws(
    () =>
      assertTaskDispatchPrerequisites(
        projection("accepted", "done", "current", { decisionMissing: true }),
        "task_work",
      ),
    /deriving decision dec_gate is missing/u,
  );
  assert.throws(
    () => assertTaskDispatchPrerequisites(projection("accepted", "done", "current", { pending: true }), "task_work"),
    /projection cut unavailable/u,
  );
});

test("accepted stale derives is resolved while proposed stale derives keeps its accept guidance", () => {
  assert.doesNotThrow(() =>
    assertTaskDispatchPrerequisites(
      projection("accepted", "done", "current", { derivesFreshness: "suspect" }),
      "task_work",
    ),
  );
  assert.throws(
    () =>
      assertTaskDispatchPrerequisites(
        projection("proposed", "done", "current", { derivesFreshness: "suspect" }),
        "task_work",
      ),
    /ha decision accept dec_gate; derives relation rel-derives is suspect/u,
  );
});

test("an explicit stacked baseline admits a consented current upstream delivery", () => {
  const upstream = stackSnapshot("task_base"),
    downstream = stackOn(stackSnapshot("task_work", "active"), upstream);
  const read = projection("accepted", "in_review");
  const stacked = {
    ...read,
    read: (id: string) => ({
      status: "ready",
      watermark: 1,
      sourceRevision: 1,
      snapshot: id === "task_base" ? upstream : downstream,
    }),
  } as unknown as TaskProjection;
  assert.doesNotThrow(() => assertTaskDispatchPrerequisites(stacked, "task_work"));
});

for (const scenario of [
  "no review",
  "no consent",
  "old iteration",
  "old submission",
  "old review digest",
  "changes requested",
  "not stacked",
  "different anchor",
  "different execution",
  "cut mismatch",
] as const) {
  test(`stacked dispatch refuses ${scenario}`, () => {
    let upstream = stackSnapshot("task_base");
    let downstream = stackOn(stackSnapshot("task_work", "active"), upstream);
    if (scenario === "no review") upstream = { ...upstream, reviews: [] };
    if (scenario === "no consent") upstream = { ...upstream, consents: [] };
    if (scenario === "old iteration") upstream = { ...upstream, task: { ...upstream.task!, iteration: 1 } };
    if (scenario === "old submission")
      upstream = {
        ...upstream,
        reviews: upstream.reviews.map((review) => ({ ...review, submissionDigest: `sha256:${"c".repeat(64)}` })),
      };
    if (scenario === "old review digest")
      upstream = {
        ...upstream,
        consents: upstream.consents.map((consent) => ({ ...consent, reviewDigest: `sha256:${"c".repeat(64)}` })),
      };
    if (scenario === "changes requested")
      upstream = {
        ...upstream,
        reviews: [...upstream.reviews, { ...upstream.reviews[0]!, reviewId: "request", verdict: "changes_requested" }],
      };
    if (scenario === "not stacked") downstream = stackSnapshot("task_work", "active");
    if (scenario === "different anchor" || scenario === "different execution") {
      downstream = {
        ...downstream,
        executions: downstream.executions.map((execution) => ({
          ...execution,
          deliveryBaseline: {
            kind: "commit",
            commitSha: scenario === "different anchor" ? "c".repeat(40) : "a".repeat(40),
            stackOn: {
              taskId: "task_base",
              executionId: scenario === "different execution" ? "old-execution" : "exe-task_base",
            },
          },
        })),
      };
    }
    const read = projection("accepted", "in_review");
    assert.throws(
      () =>
        assertTaskDispatchPrerequisites(
          {
            ...read,
            read: (id: string) => ({
              status: "ready",
              watermark: scenario === "cut mismatch" ? 2 : 1,
              sourceRevision: 1,
              snapshot: id === "task_base" ? upstream : downstream,
            }),
          } as unknown as TaskProjection,
          "task_work",
        ),
      /unresolved dispatch prerequisites/u,
    );
  });
}

test("a stacked dependency does not hide an unfinished transitive dependency", () => {
  const upstream = stackSnapshot("task_base"),
    downstream = stackOn(stackSnapshot("task_work", "active"), upstream),
    read = projection("accepted", "in_review"),
    closure = read.readTaskDependencyClosure(["task/task_work"]);
  assert.throws(
    () =>
      assertTaskDispatchPrerequisites(
        {
          ...read,
          readTaskDependencyClosure: () => ({
            ...closure,
            rows: [...closure.rows, edge("task/task_base", "task/task_deeper", "depends-on")],
          }),
          readTaskStatuses: () => ({
            ...read.readTaskStatuses(),
            rows: [...read.readTaskStatuses().rows, { taskId: "task_deeper", status: "active" }],
          }),
          read: (id: string) => ({
            status: "ready",
            watermark: 1,
            sourceRevision: 1,
            snapshot: id === "task_base" ? upstream : id === "task_work" ? downstream : stackSnapshot(id, "active"),
          }),
        } as unknown as TaskProjection,
        "task_work",
      ),
    /task_deeper \(active\)/u,
  );
});

test("ordinary done dependencies retain their completion semantics", () => {
  const read = projection("accepted", "done"),
    closure = read.readTaskDependencyClosure(["task/task_work"]);
  assert.doesNotThrow(() =>
    assertTaskDispatchPrerequisites(
      {
        ...read,
        readTaskDependencyClosure: () => ({
          ...closure,
          rows: [...closure.rows, edge("task/task_base", "task/task_deeper", "depends-on")],
        }),
        readTaskStatuses: () => ({
          ...read.readTaskStatuses(),
          rows: [...read.readTaskStatuses().rows, { taskId: "task_deeper", status: "active" }],
        }),
      } as unknown as TaskProjection,
      "task_work",
    ),
  );
});

for (const scenario of ["suspect", "cycle"] as const) {
  test(`approved stack does not clear a ${scenario} relation`, () => {
    const upstream = stackSnapshot("task_base"),
      downstream = stackOn(stackSnapshot("task_work", "active"), upstream),
      read = projection("accepted", "in_review", scenario === "suspect" ? "suspect" : "current", {
        dependencyCycle: scenario === "cycle",
      });
    assert.throws(
      () =>
        assertTaskDispatchPrerequisites(
          {
            ...read,
            read: (id: string) => ({
              status: "ready",
              watermark: 1,
              sourceRevision: 1,
              snapshot: id === "task_base" ? upstream : downstream,
            }),
          } as unknown as TaskProjection,
          "task_work",
        ),
      new RegExp(scenario, "u"),
    );
  });
}

test("a done explicit stack still requires its pinned approved cut and active relation", () => {
  const upstream = stackSnapshot("task_base", "done"),
    downstream = stackOn(stackSnapshot("task_work", "active"), upstream),
    read = projection("accepted", "done"),
    withTarget = (target: typeof upstream) =>
      ({
        ...read,
        read: (id: string) => ({
          status: "ready",
          watermark: 1,
          sourceRevision: 1,
          snapshot: id === "task_base" ? target : downstream,
        }),
      }) as unknown as TaskProjection;
  assert.doesNotThrow(() => assertTaskDispatchPrerequisites(withTarget(upstream), "task_work"));
  assert.throws(
    () => assertTaskDispatchPrerequisites(withTarget({ ...upstream, reviews: [] }), "task_work"),
    /stacked dependency/u,
  );
  assert.throws(
    () =>
      assertTaskDispatchPrerequisites(
        {
          ...withTarget(upstream),
          readTaskDependencyClosure: () => ({ status: "ready", watermark: 1, sourceRevision: 1, rows: [] }),
        } as unknown as TaskProjection,
        "task_work",
      ),
    /stacked dependency/u,
  );
});

describe("task-pin-gui-protocol", () => {
  /**
   * GUI task pin/unpin 与顶层 Entity Pin 共用 durable write path，payload 仍保持闭集。
   */
  test("GUI task pin ingress maps onto the Entity Pin action", () => {
    const pin = parseDaemonRpcParams("repo.task.pin", {
      repo: { repoId: "alpha" },
      payload: { taskId: "task_current" },
    });
    assert.equal(pin.ok, true);
    assert.deepEqual(actionForDaemonMethod("repo.task.pin", { taskId: "task_current" }), {
      kind: "entity-pin",
      taskId: "task_current",
    });
    assert.deepEqual(actionForDaemonMethod("repo.task.unpin", { taskId: "task_current" }), {
      kind: "entity-unpin",
      taskId: "task_current",
    });
    assert.equal(commandClassForAction("entity-pin"), "repo-write");
  });

  test("GUI entity unpin ingress maps onto the Entity Pin action by ref", () => {
    const unpin = parseDaemonRpcParams("repo.entity.unpin", {
      repo: { repoId: "alpha" },
      payload: { entityRef: "decision/dec_pin" },
    });
    assert.equal(unpin.ok, true);
    assert.deepEqual(actionForDaemonMethod("repo.entity.unpin", { entityRef: "schedule/sch_1" }), {
      kind: "entity-unpin",
      entityRef: "schedule/sch_1",
    });
    // 非本仓 EntityRef 的拒绝在 runEntityPinAction 的写入边界;这里锁 GUI 载荷闭集。
    assert.equal(
      parseDaemonRpcParams("repo.entity.unpin", {
        repo: { repoId: "alpha" },
        payload: { entityRef: "decision/dec_pin", taskId: "task_current" },
      }).ok,
      false,
    );
    assert.equal(
      parseDaemonRpcParams("repo.entity.unpin", { repo: { repoId: "alpha" }, payload: { entityRef: "" } }).ok,
      false,
    );
    assert.equal(
      daemonActionRoutes.some((entry) => entry.method === "repo.entity.unpin"),
      true,
    );
  });

  test("GUI pin ingress stays closed to the renderer", () => {
    // 声明的 payload 只有 taskId:任何其它 amend 字段在 RPC 校验层就被拒。
    for (const method of ["repo.task.pin", "repo.task.unpin"]) {
      const extra = parseDaemonRpcParams(method, {
        repo: { repoId: "alpha" },
        payload: { taskId: "task_current", patches: [{ field: "title", value: "smuggled" }] },
      });
      assert.equal(extra.ok, false, `${method} must reject an amend patch`);
      assert.equal(
        parseDaemonRpcParams(method, { repo: { repoId: "alpha" }, payload: { taskId: "" } }).ok,
        false,
        `${method} must reject an empty taskId`,
      );
    }
    assert.equal(
      daemonActionRoutes.some(({ method }) => method === "repo.task.run"),
      false,
      "the generic task action RPC must stay off the GUI bridge",
    );
    for (const method of ["repo.task.pin", "repo.task.unpin"])
      assert.equal(
        daemonActionRoutes.some((entry) => entry.method === method),
        true,
        `${method} must be registered`,
      );
  });

  test("EntityRef pin authorization resolves the target kind base action", () => {
    assert.equal(policyActionForTarget({ kind: "entity-pin" }, "task/task_current"), "task/pin");
    assert.equal(policyActionForTarget({ kind: "entity-pin" }, "decision/dec_pin"), "decision/pin");
    assert.equal(policyActionForTarget({ kind: "entity-unpin" }, "schedule/sch-1"), "schedule/unpin");
  });
});

describe("task-assignment-gui-protocol", () => {
  test("assignment GUI aliases keep version and target on the canonical action", () => {
    for (const target of [{ personId: "person-a" }, { nodeId: "node-a" }, { teamId: "team-a" }]) {
      const payload = { taskId: "task-a", expectedVersion: 4, ...target };
      assert.deepEqual(actionForDaemonMethod("repo.task.assign", payload), { kind: "task-assign", ...payload });
      assert.equal(parseDaemonRpcParams("repo.task.assign", { repo: { repoId: "repo-a" }, payload }).ok, true);
      assert.equal(
        parseDaemonRpcParams("repo.task.assign", {
          repo: { repoId: "repo-a" },
          payload: { ...payload, principal: "client-person" },
        }).ok,
        false,
      );
    }
    assert.equal(
      parseDaemonRpcParams("repo.task.unassign", { repo: { repoId: "repo-a" }, payload: { taskId: "task-a" } }).ok,
      false,
    );
  });

  test("task read accepts the canonical assignment and rejects malformed assignments", () => {
    const value = {
      schema: "task/v2",
      taskId: "task-a",
      title: "A",
      taskClass: "standard",
      status: "planned",
      graph: {},
      currentNode: "implementation",
      iteration: 1,
      createdBy: { principal: { personId: "person-a" }, executor: null },
      completionGateIds: [],
      presetSnapshotDigest: null,
      pinned: false,
    };
    assert.equal(task(value), true);
    for (const assignment of [
      null,
      { assignee: { kind: "person", personId: "person-a", nodeId: "node-a" }, expiresAt: "2099-01-01T00:00:00.000Z" },
      { assignee: { kind: "team", teamId: "team-a" }, expiresAt: "2099-01-01T00:00:00.000Z" },
    ])
      assert.equal(task({ ...value, assignment }), true);
    for (const assignment of [
      {},
      { assignee: { kind: "node", nodeId: "" }, expiresAt: "2099-01-01T00:00:00.000Z" },
      { assignee: { kind: "team", teamId: "team-a" }, expiresAt: "bad" },
    ])
      assert.equal(task({ ...value, assignment }), false);
  });

  test("selection and claimable reads never accept a client principal or node", () => {
    assert.equal(
      parseDaemonRpcParams("repo.tasks.assignmentDirectory", {
        repo: { repoId: "repo-a" },
        payload: { taskId: "task-a" },
      }).ok,
      true,
    );
    for (const payload of [
      { taskId: "task-a", nodeId: "node-a" },
      { taskId: "task-a", personId: "owner" },
    ])
      assert.equal(
        parseDaemonRpcParams("repo.tasks.assignmentDirectory", { repo: { repoId: "repo-a" }, payload }).ok,
        false,
      );
    assert.equal(parseDaemonRpcParams("repo.tasks.claimable", { repo: { repoId: "repo-a" } }).ok, true);
    assert.equal(
      parseDaemonRpcParams("repo.tasks.claimable", { repo: { repoId: "repo-a" }, payload: { nodeId: "node-a" } }).ok,
      false,
    );
  });
});
