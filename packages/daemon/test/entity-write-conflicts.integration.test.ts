// harness-test-tier: integration
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { makeTaskEventReader, openSqliteEventStore } from "@harness-anything/storage";
import { DomainConflictError, attributeEntityActionCriterion } from "@harness-anything/kernel";
import { TaskEventStoreError } from "@harness-anything/kernel/internal/ports/task-event-store.ts";

import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { connectSocket, JsonRpcLineClient } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { DecisionReviewContentConflictError, fatalCellError } from "../src/daemon-host/repo-cell-errors.ts";
import { ArtifactEntityServiceError } from "@harness-anything/application/internal/artifact-entity-service";
import {
  SettingsActionError,
  SettingsProjectionError,
} from "@harness-anything/kernel/internal/domain/settings-action-contract";
import { startDaemon, type RunningDaemon } from "../src/daemon-host/runtime.ts";
import {
  openBootstrappedRepoCell,
  registerSettledBootstrappedDaemonRepo,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { grantArtifactKindScopes, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { evidence, git, initRepo } from "./task-surface.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const binding = withPolicyGroup(
  {
    actor: { principal: { personId: "writer" }, executor: null },
    source: "local" as const,
  },
  "contributor",
);
const declaration = {
  id: "conflict-note",
  entityType: "artifact",
  idPrefix: "CFN",
  display: { singular: "Conflict Note", plural: "Conflict Notes" },
  descriptorSchemaRef: "schema://artifact-descriptor",
  store: { pathTemplate: "entities/conflict-notes/{id}.json" },
  locatorKinds: ["repository-path"],
  attributes: { region: { type: "string" }, checked: { type: "boolean" } },
};

test("two edges at the same entity fence distinguish new intent from an exact retry", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-conflicts-")),
    repoId = workspaceId("entity-conflicts");
  initRepo(rootDir);
  writeFileSync(path.join(rootDir, "source.md"), "accepted bytes\n");
  let cell = await openBootstrappedRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "center" });
  try {
    const kind = await cell.run(
      { kind: "vertical-kind-upsert", kindId: declaration.id, expectedVersion: 0, declaration },
      binding,
    );
    assert.equal(kind.outcome, "applied", JSON.stringify(kind));
    const entityKind = JSON.parse(String(kind.evidence)).kindRef as string;
    grantArtifactKindScopes(repoId, entityKind);
    const imported = await cell.run(
      { mode: "snapshot", kind: "entity-import", entityKind, locator: "source.md", expectedVersion: 0 },
      binding,
    );
    assert.equal(imported.outcome, "applied", JSON.stringify(imported));
    const entityId = String(imported.entityId),
      update = {
        kind: "entity-update",
        entityKind,
        entityId,
        expectedVersion: imported.revision,
        title: "edge one",
        attributes: { region: "north", checked: true },
      };
    const [winner, loser] = await Promise.all([
      cell.run(update, binding),
      cell.run({ ...update, title: "edge two" }, binding),
    ]);
    t.diagnostic(JSON.stringify({ winner, loser }));
    assert.equal(winner.outcome, "applied", JSON.stringify(winner));
    assert.equal(loser.code, "revision_conflict", JSON.stringify(loser));
    assert.equal(loser.outcome, "op_rejected");
    assert.equal(cell.status().state, "attached");
    const retry = await cell.run({ ...update, attributes: { checked: true, region: "north" } }, binding);
    assert.equal(retry.opId, winner.opId);
    assert.equal(retry.outcome, "no_changes", JSON.stringify(retry));
    for (const changed of [
      { attributes: { region: "south", checked: true } },
      { locator: "elsewhere.md" },
      { contentVersion: "sha256:" + "b".repeat(64) },
    ]) {
      const rejected = await cell.run({ ...update, ...changed }, binding);
      assert.equal(rejected.code, "revision_conflict", JSON.stringify(rejected));
    }
    await waitForFixturePublication(cell, winner.opId, binding);
    const descriptorPath = `harness/entities/conflict-notes/${entityId}.json`;
    assert.equal(JSON.parse(readFileSync(path.join(rootDir, descriptorPath), "utf8")).title, "edge one");
    assert.equal(JSON.parse(git(rootDir, "show", `HEAD:${descriptorPath}`)).title, "edge one");
    rmSync(path.join(rootDir, "source.md"));
    await cell.close();
    cell = await openBootstrappedRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "recovered-center" });
    assert.equal((await cell.run(update, binding)).opId, winner.opId);
    const content = await cell.read("repo.entity.content.read", { entityKind, entityId, path: "source.md" }, binding);
    assert.equal(content.content, "accepted bytes\n");
    const events = makeTaskEventReader({ repoId, rootDir }).read().events;
    assert.equal(events.filter((event) => event.type === "entity_updated").length, 1);
    const archive = {
      kind: "entity-archive",
      entityKind,
      entityId,
      expectedVersion: winner.revision,
      reason: "retire accepted note",
    };
    const archived = await cell.run(archive, binding);
    assert.equal(archived.outcome, "applied", JSON.stringify(archived));
    assert.equal((await cell.run(archive, binding)).opId, archived.opId);
    const changedReason = await cell.run({ ...archive, reason: "different retirement intent" }, binding);
    assert.equal(changedReason.code, "revision_conflict", JSON.stringify(changedReason));
    const deletion = {
      kind: "entity-delete",
      entityKind,
      entityId,
      expectedVersion: archived.revision,
      reason: "delete accepted note",
    };
    const deleted = await cell.run(deletion, binding);
    assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));
    const deleteRetry = await cell.run(deletion, binding);
    assert.equal(deleteRetry.outcome, "no_changes", JSON.stringify(deleteRetry));
    assert.equal(deleteRetry.opId, deleted.opId);
    await cell.close();
    cell = await openBootstrappedRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "deleted-recovery" });
    assert.equal((await cell.run(deletion, binding)).opId, deleted.opId);
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("JSON-RPC returns domain conflicts during concurrent reads without recovering the writer", async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-entity-conflict-rpc-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    repoId = "entity-conflict-rpc";
  mkdirSync(rootDir);
  initRepo(rootDir);
  mkdirSync(path.join(rootDir, "harness"));
  writeFileSync(path.join(rootDir, "source.md"), "RPC accepted bytes\n");

  signInPolicyTestUser(userRoot, "writer", [repoId], "admin");
  const prepared = await openBootstrappedRepoCell({
    repoId: workspaceId(repoId),
    rootDir: canonicalRoot(rootDir),
    ownerId: "prepare-rpc",
  });
  await prepared.close();
  await registerSettledBootstrappedDaemonRepo({
    canonicalRoot: rootDir,
    repoId,
    userRoot,
    createConvenienceLinks: false,
  });
  let daemon: RunningDaemon | undefined, client: JsonRpcLineClient | undefined;
  try {
    const started = await startDaemon({ daemonId: repoId, userRoot });
    assert.ok(!("pid" in started));
    daemon = started;
    const socket = await connectSocket(daemon.endpoint, 2000);
    client = new JsonRpcLineClient(socket, socket);
    const rpc = client;
    await rpc.request("protocol.hello", {
      protocolVersion: currentDaemonProtocolVersion,
      buildCommit: daemonBuildStamp().commit,
    });
    const run = (action: Record<string, unknown>) => {
      const { kind, ...payload } = action;
      return rpc.request(kind === "vertical-kind-upsert" ? "repo.vertical.kind.upsert" : "repo.entity.import", {
        repo: { repoId },
        payload,
      } as Parameters<typeof rpc.request>[1]);
    };
    const kind = await run({ kind: "vertical-kind-upsert", kindId: declaration.id, expectedVersion: 0, declaration });
    assert.equal(kind.outcome, "applied", JSON.stringify(kind));
    const entityKind = JSON.parse(String(kind.evidence)).kindRef as string;
    grantArtifactKindScopes(repoId, entityKind);
    const imported = await run({
      kind: "entity-import",
      entityKind,
      locator: "source.md",
      mode: "snapshot",
      expectedVersion: 0,
    });
    assert.equal(imported.outcome, "applied", JSON.stringify(imported));
    const importRetry = await run({
      kind: "entity-import",
      entityKind,
      locator: "source.md",
      mode: "snapshot",
      expectedVersion: 0,
    });
    assert.equal(importRetry.outcome, "no_changes", JSON.stringify(importRetry));
    assert.equal(importRetry.entityId, imported.entityId);
    assert.equal(importRetry.opId, imported.opId);
    const acceptedPayload = {
      entityKind,
      entityId: String(imported.entityId),
      expectedVersion: Number(imported.revision),
      title: "RPC winner",
    };
    const winner = await rpc.request("repo.entity.update", { repo: { repoId }, payload: acceptedPayload });
    assert.equal(winner.outcome, "applied", JSON.stringify(winner));
    const retry = await rpc.request("repo.entity.update", { repo: { repoId }, payload: acceptedPayload });
    assert.equal(retry.outcome, "no_changes", JSON.stringify(retry));
    assert.equal(retry.opId, winner.opId);
    const payload = { ...acceptedPayload, title: "RPC competing draft" };
    const before = await rpc.request("daemon.status", {});
    // First the single-client observation, then the same socket with the GUI's concurrent read shape.
    const direct = await rpc.request("repo.entity.update", { repo: { repoId }, payload });
    t.diagnostic(`direct=${JSON.stringify(direct)}`);
    assert.equal(direct.code, "revision_conflict");
    const results = await Promise.allSettled([
      rpc.request("repo.entity.update", { repo: { repoId }, payload }),
      ...Array.from({ length: 8 }, () =>
        rpc.request("repo.entity.content.read", {
          repo: { repoId },
          payload: { entityKind, entityId: payload.entityId, path: "source.md" },
        }),
      ),
    ]);
    t.diagnostic(`concurrent=${JSON.stringify(results)}`);
    for (const result of results) assert.equal(result.status, "fulfilled", JSON.stringify(result));
    const conflict = (results[0] as PromiseFulfilledResult<Record<string, unknown>>).value;
    assert.equal(conflict.code, "revision_conflict");
    for (const result of results.slice(1)) {
      assert.equal((result as PromiseFulfilledResult<Record<string, unknown>>).value.content, "RPC accepted bytes\n");
    }
    const after = await rpc.request("daemon.status", {});
    t.diagnostic(`status before=${JSON.stringify(before.repos)} after=${JSON.stringify(after.repos)}`);
    const rows = after.repos as { state: string; generation: number }[];
    assert.equal(rows[0]?.state, "attached");
    assert.equal(rows[0]?.generation, (before.repos as { generation: number }[])[0]?.generation);
    const subsequent = await rpc.request("repo.entity.content.read", {
      repo: { repoId },
      payload: { entityKind, entityId: payload.entityId, path: "source.md" },
    });
    assert.equal(subsequent.content, "RPC accepted bytes\n");
    const queried = await rpc.request("repo.entity.rows.read", { repo: { repoId } });
    const entity = (queried.rows as { entityId: string; title: string; revision: number }[]).find(
      (row) => row.entityId === payload.entityId,
    );
    assert.equal(entity?.title, "RPC winner");
    assert.equal(entity?.revision, winner.revision);

    const settingsBefore = await rpc.request("repo.settings.read", { repo: { repoId } });
    assert.ok(Number(settingsBefore.revision) > 0, JSON.stringify(settingsBefore));
    const settingsApplied = await rpc.request("repo.settings.update", {
      repo: { repoId },
      payload: {
        reviewReturnBudget: 8,
        expectedVersion: Number(settingsBefore.revision),
        idempotencyKey: "settings-rpc-first",
      },
    });
    assert.equal(settingsApplied.outcome, "applied", JSON.stringify(settingsApplied));
    const staleSettings = await rpc.request("repo.settings.update", {
      repo: { repoId },
      payload: { reviewReturnBudget: 9, expectedVersion: 0, idempotencyKey: "settings-rpc-stale" },
    });
    assert.equal(staleSettings.code, "revision_conflict", JSON.stringify(staleSettings));
    const statusAfterSettings = await rpc.request("daemon.status", {}),
      settingsRow = (statusAfterSettings.repos as { repoId: string; state: string }[]).find(
        (row) => row.repoId === repoId,
      );
    t.diagnostic(`settings stale=${JSON.stringify(staleSettings)} status=${JSON.stringify(statusAfterSettings.repos)}`);
    assert.equal(settingsRow?.state, "attached", JSON.stringify(statusAfterSettings.repos));
    const subsequentSettings = await rpc.request("repo.settings.update", {
      repo: { repoId },
      payload: {
        reviewReturnBudget: 10,
        expectedVersion: Number(settingsApplied.revision),
        idempotencyKey: "settings-rpc-after-stale",
      },
    });
    assert.equal(subsequentSettings.outcome, "applied", JSON.stringify(subsequentSettings));
    const settledSettingsStatus = await rpc.request("daemon.status", {}),
      settledSettingsRow = (settledSettingsStatus.repos as { repoId: string; state: string }[]).find(
        (row) => row.repoId === repoId,
      );
    assert.equal(settledSettingsRow?.state, "attached", JSON.stringify(settledSettingsStatus.repos));
  } finally {
    client?.close();
    await daemon?.stop();
    removeTempRepository(parent);
  }
});

test("domain CAS rejections answer only their command and keep the RepoCell attached", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-domain-cas-")),
    admin = withPolicyGroup({ actor: binding.actor, source: "local" as const }, "admin");
  initRepo(rootDir);
  const cell = await openBootstrappedRepoCell({
    repoId: workspaceId("domain-cas"),
    rootDir: canonicalRoot(rootDir),
    ownerId: "domain-cas",
  });
  const generation = cell.status().generation;
  // Checked before the next run: a latched cell would otherwise be silently recovered by it.
  const assertAttachedAfter = (label: string, receipt: Record<string, unknown>) => {
    const status = cell.status();
    t.diagnostic(`${label}: code=${String(receipt.code)} status=${JSON.stringify(status)}`);
    assert.equal(receipt.outcome, "op_rejected", `${label} ${JSON.stringify(receipt)}`);
    assert.match(String(receipt.code), /^(revision|version)_conflict$/u, `${label} ${JSON.stringify(receipt)}`);
    assert.equal(status.state, "attached", `${label} ${JSON.stringify(status)}`);
    assert.equal(status.causeClass, null, `${label} ${JSON.stringify(status)}`);
    assert.equal(status.generation, generation, `${label} ${JSON.stringify(status)}`);
  };
  try {
    for (const taskId of ["task_cas_source", "task_cas_target"]) {
      const created = await cell.run({ kind: "task-create", taskId, title: taskId }, admin);
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, admin);
    }
    const relate = {
      kind: "relation-relate",
      sourceRef: "task/task_cas_source",
      targetRef: "task/task_cas_target",
      relationType: "depends-on",
      rationale: "first intent",
      expectedVersion: 0,
    };
    const related = await cell.run(relate, admin);
    assert.equal(related.outcome, "applied", JSON.stringify(related));
    assertAttachedAfter(
      "relation-relate changed facets",
      await cell.run({ ...relate, rationale: "other intent" }, admin),
    );
    assertAttachedAfter(
      "relation-unrelate stale fence",
      await cell.run(
        {
          kind: "relation-unrelate",
          relationId: String(related.relationId),
          reason: "stale fence",
          expectedVersion: Number(related.revision) + 7,
        },
        admin,
      ),
    );
    const todo = await cell.run({ kind: "todo-add", text: "stale todo fence" }, admin);
    assert.equal(todo.outcome, "applied", JSON.stringify(todo));
    const todoId = (evidence(todo) as { todo: { id: string } }).todo.id;
    assertAttachedAfter(
      "todo-done stale fence",
      await cell.run({ kind: "todo-done", todoId, expectedVersion: Number(todo.revision) + 7 }, admin),
    );
    const kind = await cell.run(
      { kind: "vertical-kind-upsert", kindId: declaration.id, expectedVersion: 0, declaration },
      admin,
    );
    assert.equal(kind.outcome, "applied", JSON.stringify(kind));
    assertAttachedAfter(
      "vertical-kind-upsert stale fence",
      await cell.run(
        {
          kind: "vertical-kind-upsert",
          kindId: declaration.id,
          expectedVersion: Number(kind.revision) + 7,
          declaration: { ...declaration, display: { singular: "Stale", plural: "Stales" } },
        },
        admin,
      ),
    );
    const done = await cell.run({ kind: "todo-done", todoId }, admin);
    assert.equal(done.outcome, "applied", JSON.stringify(done));
    assert.equal(cell.status().generation, generation);
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("real SQLite writer divergence remains fatal while rejected entity CAS is recoverable", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-conflict-storage-")),
    store = openSqliteEventStore({ repoId: "storage-conflict", databasePath: path.join(root, "ledger.sqlite") });
  try {
    store.claimWriter({ repoId: "storage-conflict", holder: "current", epoch: 2 });
    assert.throws(
      () => store.claimWriter({ repoId: "storage-conflict", holder: "stale", epoch: 1 }),
      (error: unknown) =>
        error instanceof Error && "code" in error && error.code === "revision_conflict" && fatalCellError(error),
    );
    assert.equal(fatalCellError(new ArtifactEntityServiceError("revision_conflict", "stale entity revision")), false);
    assert.equal(fatalCellError(new SettingsActionError("revision_conflict", "stale settings revision")), false);
    assert.equal(fatalCellError(new SettingsActionError("invalid_command", "invalid settings input")), false);
    assert.equal(fatalCellError(new SettingsProjectionError("canonical settings projection is unavailable")), true);
    const contentConflict = new DecisionReviewContentConflictError("old-digest", "current-digest");
    assert.equal(contentConflict.code, "version_conflict");
    assert.equal(fatalCellError(contentConflict), false);
    assert.ok(contentConflict instanceof DomainConflictError);
    for (const code of ["revision_conflict", "version_conflict"] as const)
      assert.equal(fatalCellError(new DomainConflictError(code, "stale aggregate fence")), false, `typed ${code}`);
    assert.equal(fatalCellError(new TaskEventStoreError("revision_conflict", "store writer divergence")), true);
    assert.equal(fatalCellError(new TaskEventStoreError("invalid_store", "unreadable canonical store")), true);
    assert.equal(
      fatalCellError(Object.assign(new Error(contentConflict.message), { code: "version_conflict" })),
      true,
      "the code and message alone do not supply the content conflict's domain type",
    );
    for (const actionId of ["install", "delete"]) {
      for (const kind of ["agent", "squad"]) {
        const conflict = attributeEntityActionCriterion(
          Object.assign(new Error("stale declaration revision"), { code: "revision_conflict" }),
          actionId,
          `${kind}/entity-revision`,
        );
        assert.equal(fatalCellError(conflict), false, `${kind} ${actionId} CAS is recoverable`);
      }
    }
    assert.equal(
      fatalCellError(
        attributeEntityActionCriterion(
          Object.assign(new Error("stale retirement revision"), { code: "revision_conflict" }),
          "retire",
          "agent/entity-revision",
        ),
      ),
      false,
    );
    for (const [code, actionId, criterionRef] of [
      ["invalid_store", "install", "agent/entity-revision"],
      ["revision_conflict", "publish", "agent/entity-revision"],
      ["revision_conflict", "install", "agent/declaration-schema"],
      ["revision_conflict", "retire", "squad/entity-revision"],
    ]) {
      assert.equal(
        fatalCellError(
          attributeEntityActionCriterion(Object.assign(new Error(code), { code }), actionId, criterionRef),
        ),
        true,
        `${code} ${actionId} ${criterionRef} still latches`,
      );
    }
    assert.equal(
      fatalCellError(
        Object.assign(new Error("forged criterion"), {
          code: "revision_conflict",
          actionId: "install",
          criterionRef: "agent/entity-revision",
        }),
      ),
      true,
      "plain external fields do not supply compiler attribution",
    );
    assert.equal(
      fatalCellError(Object.assign(new Error("unclassified revision divergence"), { code: "revision_conflict" })),
      true,
    );
    assert.equal(
      fatalCellError(Object.assign(new Error("unreadable canonical store"), { code: "invalid_store" })),
      true,
    );
  } finally {
    store.close();
    removeTempRepository(root);
  }
});
