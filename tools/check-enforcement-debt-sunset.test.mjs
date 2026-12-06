// harness-test-tier: contract
// dec_C68A9B5C29E1A9A4A6190A7830/CH3: sunset gate reads derived task status from the task projection
// instead of harness/tasks/**/INDEX.md on disk.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { REPLAY_TASK_GRAPH, serializePersistedCanonicalEvent, sha256Text } from "@harness-anything/kernel";
import { writeDaemonRegistryRepo } from "@harness-anything/kernel/daemon-registry";
import { makeTaskProjection } from "@harness-anything/storage/projection";
import { realizedDecisionBody } from "./fixtures/task-plan.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const checkerPath = path.join(repoRoot, "tools/check-enforcement-debt-sunset.mjs");
const now = "2026-07-07T00:00:00.000Z";
const actor = { principal: { personId: "person-sunset-test" }, executor: null };

test("enforcement debt sunset check skips public-only checkouts without private harness roots", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-d4-public-"));
  try {
    const result = runChecker(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /skipped/);
  } finally {
    cleanupDir(root);
  }
});

test("enforcement debt sunset check fails active decisions with overdue unfinished enforcement tasks", () => {
  const root = makeHarnessRoot();
  try {
    writeDecision(root, {
      decisionId: "dec_OVERDUE",
      state: "in_effect",
      decidedAt: "2026-06-01T00:00:00.000Z",
      targetTaskId: "task_OVERDUE",
      rationale: "ADR names an enforcement gate that must be implemented.",
    });
    seedProjectedTasks(root, [
      {
        taskId: "task_OVERDUE",
        title: "Implement enforcement gate for ADR",
        status: "active",
      },
    ]);

    const result = runChecker(root);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /dec_OVERDUE derives task_OVERDUE \(active,/);
    assert.match(result.stderr, /overdue enforcement task/);
  } finally {
    cleanupDir(root);
  }
});

test("enforcement debt sunset check ignores dematerialized completed/archived enforcement tasks and ordinary derived work", () => {
  const root = makeHarnessRoot();
  try {
    assert.equal(existsSync(path.join(root, "harness/tasks")), false);
    writeDecision(root, {
      decisionId: "dec_DONE",
      state: "in_effect",
      decidedAt: "2026-06-01T00:00:00.000Z",
      targetTaskId: "task_DONE",
      rationale: "ADR names an enforcement gate that must be implemented.",
    });
    writeDecision(root, {
      decisionId: "dec_ARCHIVED",
      state: "in_effect",
      decidedAt: "2026-06-01T00:00:00.000Z",
      targetTaskId: "task_ARCHIVED",
      rationale: "ADR names a boundary contract gate.",
    });
    writeDecision(root, {
      decisionId: "dec_CANCELLED",
      state: "in_effect",
      decidedAt: "2026-06-01T00:00:00.000Z",
      targetTaskId: "task_CANCELLED",
      rationale: "Superseded enforcement check.",
    });
    writeDecision(root, {
      decisionId: "dec_ORDINARY",
      state: "in_effect",
      decidedAt: "2026-06-01T00:00:00.000Z",
      targetTaskId: "task_ORDINARY",
      rationale: "Ordinary feature work.",
    });
    seedProjectedTasks(root, [
      {
        taskId: "task_DONE",
        title: "Implement enforcement gate for ADR",
        status: "done",
      },
      {
        taskId: "task_ARCHIVED",
        title: "Implement boundary contract gate",
        status: "done",
        packageDisposition: "archived",
      },
      {
        taskId: "task_CANCELLED",
        title: "Implement superseded check",
        status: "cancelled",
      },
      {
        taskId: "task_ORDINARY",
        title: "Build ordinary feature",
        status: "active",
      },
    ]);

    const result = runChecker(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /4 aged active derives relation\(s\) scanned, 0 overdue enforcement task/);
  } finally {
    cleanupDir(root);
  }
});

test("enforcement debt sunset check fails closed when a derived enforcement task is missing from projection", () => {
  const root = makeHarnessRoot();
  try {
    writeDecision(root, {
      decisionId: "dec_MISSING",
      state: "in_effect",
      decidedAt: "2026-06-01T00:00:00.000Z",
      targetTaskId: "task_MISSING",
      rationale: "ADR names a sunset boundary gate.",
    });
    seedProjectedTasks(root, []);

    const result = runChecker(root);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /dec_MISSING derives task_MISSING \(missing,/);
  } finally {
    cleanupDir(root);
  }
});

test("enforcement debt sunset check reads the live remote-edge replica projection instead of a stale local cache", () => {
  const root = makeHarnessRoot();
  const userRoot = path.join(root, ".isolated-user-root");
  const viewRoot = path.join(root, ".isolated-view-root");
  const repoId = "canonical";
  const nodeId = "edge-node-1";
  try {
    writeDecision(root, {
      decisionId: "dec_EDGE",
      state: "in_effect",
      decidedAt: "2026-06-01T00:00:00.000Z",
      targetTaskId: "task_EDGE",
      rationale: "ADR names a fleet boundary check.",
    });
    // Seed a stale pre-migration local cache where task_EDGE is still active.
    seedProjectedTasks(root, [
      {
        taskId: "task_EDGE",
        title: "Implement fleet boundary check",
        status: "active",
      },
    ]);

    writeDaemonRegistryRepo({
      userRoot,
      repoId,
      canonicalRoot: root,
      displayName: "canonical",
      mode: "remote-edge",
      authoredBranch: null,
      createConvenienceLinks: false,
    });
    const edgeConfigDir = path.join(userRoot, "fleet", "edge", repoId);
    mkdirSync(edgeConfigDir, { recursive: true });
    writeFileSync(
      path.join(edgeConfigDir, "fleet-edge.json"),
      JSON.stringify({
        schema: "fleet-edge-config/v1",
        repoId,
        nodeId,
        viewRoot,
        centerHost: "127.0.0.1",
        centerPort: 7545,
        credential: "test-only-placeholder",
      }),
      "utf8",
    );
    const viewDir = path.join(viewRoot, "repos", repoId, "views", nodeId);
    const replicaRoot = path.join(viewDir, "generations", "gen-live");
    const replicaProjectionPath = path.join(replicaRoot, ".harness", "cache", "task.sqlite");
    mkdirSync(path.dirname(replicaProjectionPath), { recursive: true });
    const pointerPath = path.join(viewDir, "current.json");
    writeFileSync(pointerPath, JSON.stringify({ id: "gen-live" }), "utf8");
    seedProjectedTasks(
      replicaRoot,
      [
        {
          taskId: "task_EDGE",
          title: "Implement fleet boundary check",
          status: "done",
        },
      ],
      replicaProjectionPath,
    );

    const liveResult = runChecker(root, userRoot);
    assert.equal(liveResult.status, 0, liveResult.stderr);
    assert.match(liveResult.stdout, /1 aged active derives relation\(s\) scanned, 0 overdue enforcement task/);

    // Removing the replica pointer must fail closed rather than falling back to the stale local cache.
    rmSync(pointerPath, { force: true });
    const missingReplica = runChecker(root, userRoot);
    assert.notEqual(missingReplica.status, 0);
    assert.match(missingReplica.stderr, /no published replica generation/);
  } finally {
    cleanupDir(root);
  }
});

function makeHarnessRoot() {
  const root = mkdtempSync(path.join(tmpdir(), "ha-d4-sunset-"));
  mkdirSync(path.join(root, "harness/decisions"), { recursive: true });
  writeFileSync(
    path.join(root, "harness/harness.yaml"),
    "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    "utf8",
  );
  return root;
}

function cleanupDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}

function writeDecision(root, options) {
  const dir = path.join(root, "harness/decisions", `decision-${options.decisionId}`);
  mkdirSync(dir, { recursive: true });
  const relations = [
    {
      relation_id: "rel_test",
      source: `decision/${options.decisionId}/CH1`,
      target: `task/${options.targetTaskId}`,
      type: "derives",
      strength: "strong",
      direction: "directed",
      origin: "declared",
      rationale: options.rationale,
      state: "active",
    },
  ];
  writeFileSync(
    path.join(dir, "decision.md"),
    [
      "---",
      "schema: decision-package/v1",
      `decision_id: ${options.decisionId}`,
      "title: Test decision",
      `state: ${options.state}`,
      'proposedAt: "2026-05-30T00:00:00.000Z"',
      `decidedAt: "${options.decidedAt}"`,
      `relations: ${JSON.stringify(relations)}`,
      "---",
    ].join("\n") + realizedDecisionBody("Test decision"),
    "utf8",
  );
}

function seedProjectedTasks(rootDir, definitions, projectionPath) {
  const events = [];
  let revision = 0;
  for (const [index, def] of definitions.entries()) {
    const base = {
      schema: "task/v2",
      taskId: def.taskId,
      title: def.title,
      taskClass: "standard",
      status: "planned",
      packageDisposition: def.packageDisposition ?? "active",
      graph: REPLAY_TASK_GRAPH,
      currentNode: "implementation",
      iteration: 0,
      pinned: false,
      createdBy: actor,
      completionGateIds: [],
      presetSnapshotDigest: null,
    };
    revision += 1;
    events.push(
      taskEnvelope(def.taskId, revision, "task_created", { task: base }, `2026-06-0${(index % 8) + 1}T00:00:00.000Z`),
    );
    if (def.status !== "planned") {
      revision += 1;
      const transitioned = { ...base, status: def.status };
      events.push(
        taskEnvelope(
          def.taskId,
          revision,
          "task_transitioned",
          {
            task: transitioned,
            mutation: { command: "transition", reason: "fixture status", fields: ["status"] },
            documentClaims: [],
          },
          `2026-06-1${(index % 8) + 1}T00:00:00.000Z`,
        ),
      );
    }
  }
  const eventStore = {
    readHead: () =>
      events.length === 0
        ? null
        : {
            revision: events.length,
            eventDigest: `sha256:${sha256Text(serializePersistedCanonicalEvent(events.at(-1)))}`,
          },
    readBatch: (cursor, maxItems) => {
      const start = cursor === null ? 0 : Number(cursor);
      const slice = events.slice(start, start + maxItems);
      return {
        sourceRevision: events.length,
        events: slice,
        cursor: start + slice.length >= events.length ? null : String(start + slice.length),
        done: start + slice.length >= events.length,
        accessedItems: slice.length,
        prefetchContent: () => new Map(),
      };
    },
    readContentBlob: () => null,
  };
  const projection = makeTaskProjection({
    rootDir,
    eventStore,
    ...(projectionPath ? { projectionPath } : {}),
  });
  try {
    projection.catchUp();
    projection.readStateDigest();
  } finally {
    projection.close();
  }
}

function taskEnvelope(taskId, revision, type, payload, occurredAt) {
  return {
    schema: "task-event/v1",
    eventId: `event-${revision}`,
    workspaceRevision: revision,
    opId: `op-${type}-${revision}`,
    taskId,
    type,
    actor,
    source: "local",
    occurredAt,
    payload,
  };
}

function runChecker(root, userRoot = path.join(root, ".isolated-user-root")) {
  return spawnSync(process.execPath, [checkerPath, "--root", root, "--now", now], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      HARNESS_DAEMON_USER_ROOT: userRoot,
    },
  });
}
