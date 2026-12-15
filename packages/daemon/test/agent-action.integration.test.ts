// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { describe } from "node:test";
import { renderEvidencePayload } from "@harness-anything/application/queries";
import { compileEntityUpsert, sha256Bytes } from "@harness-anything/kernel";
import {
  activateEmptyCanonicalGeneration,
  makeTaskEventReader,
  openEntityStore,
  openSqliteEventStore,
} from "@harness-anything/storage";
import { defaultLifecycleTaskProjectionPath } from "@harness-anything/storage/projection";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  assertAgentDispatchable,
  prepareAgentEntityDelete,
  readAgentDeclaration,
} from "../src/daemon-host/agent-entities.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { parseDaemonReadResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import { createAgentDispatchContextCases } from "./agent-action-dispatch-context.cases.ts";
import { createAgentScopeCases } from "./agent-action-scope.cases.ts";
import { openGoldenBootstrappedRepoCell as openRepoCell } from "./fixtures/task-golden-cell.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { waitForFixturePublication } from "./repo-settings.fixture.ts";
import { git, initRepo } from "./task-surface.fixtures.ts";

// --- Original host: agent-action.integration.test.ts ---
describe("agent-action", () => {
  const binding = withPolicyGroup(
    {
      actor: { principal: { personId: "person-agent-action" }, executor: null },
      source: "local" as const,
    },
    "contributor",
  );
  // A remote edge with no role binding: neither a declared repo-write role nor the local default binding holds
  // for it, so the policy is the only thing standing between this caller and a durable delete.
  const unauthorized = {
    actor: {
      principal: { personId: "person-agent-action-reader" },
      executor: { kind: "agent" as const, id: "agent-action-reader-edge" },
    },
    source: "remote_direct" as const,
    identityAuthorization: undefined,
  };
  const declaration = {
    schema: "agent-declaration/v1",
    id: "unified-agent",
    name: "Unified Agent",
    instructions: "Execute the assigned mission through the canonical action route.",
    runtimes: [{ type: "codex" }],
  };

  test("Agent install uses the executable catalog with CAS, replay, readiness, and ActionResult", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-action-"));
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId: workspaceId("agent-action"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "agent-action-test",
    });
    try {
      const packageSource = path.join(rootDir, "source", declaration.id);
      mkdirSync(packageSource, { recursive: true });
      writeFileSync(path.join(packageSource, "agent.json"), `${JSON.stringify(declaration, null, 2)}\n`);
      const preview = await cell.run(
        {
          kind: "agent-install",
          packageSource,
          dryRun: true,
          expectedVersion: 0,
          idempotencyKey: "agent-action-preview",
        },
        binding,
      );
      assert.equal(preview.outcome, "pending");
      assert.equal(preview.acceptance, null);
      assert.equal(preview.proof, undefined);
      assert.deepEqual(preview.effects, []);
      assert.equal(preview.updatedProjection, null);

      const install = {
          kind: "agent-install",
          packageSource,
          expectedVersion: 0,
          idempotencyKey: "agent-action-install",
        },
        created = await cell.run(install, binding);
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      assert.deepEqual(created.effects, ["entity-event/entity_upserted"]);
      assert.deepEqual(created.updatedProjection, {
        kind: "agent",
        ref: "agent/unified-agent",
        revision: created.revision,
      });
      await waitForFixturePublication(cell, created.opId, binding);
      const createdCommitSha = git(rootDir, "rev-parse", "HEAD");
      const createdPaths = git(
        rootDir,
        "diff-tree",
        "--no-commit-id",
        "--name-only",
        "-r",
        String(createdCommitSha),
      ).split("\n");
      assert.equal(createdPaths.includes("harness/events/segments/manifest.json"), true);
      assert.equal(createdPaths.includes("harness/agents/unified-agent.json"), true);
      assert.equal(
        JSON.parse(git(rootDir, "show", `${createdCommitSha}:harness/events/segments/manifest.json`)).cut.revision,
        created.revision,
      );
      assert.equal(created.detail?.kind, "entity_upsert");
      assert.equal(created.detail?.entityKind, "agent");
      const accepted = openSqliteEventStore({
        repoId: workspaceId("agent-action"),
        rootInput: rootDir,
        readOnly: true,
      });
      try {
        const event = accepted.event(created.opId);
        assert.equal(event?.type, "entity_upserted");
        if (event?.type !== "entity_upserted") throw new Error("accepted Agent event is not an upsert");
        assert.deepEqual(event.payload.ownedContent, {
          schema: "entity-owned-content/v1",
          ownerRef: "agent/unified-agent",
          schemaId: "agent-declaration/v1",
          schemaVersion: 1,
          content: [
            {
              sha256: event.payload.declarationDocumentClaim.sha256,
              byteLength: event.payload.declarationDocumentClaim.size,
              mediaType: "application/json",
            },
          ],
          bindings: [
            {
              path: "agents/unified-agent.json",
              contentSha256: event.payload.declarationDocumentClaim.sha256,
              policyId: "typed-entity/v1",
            },
          ],
          directories: [],
          retirements: [],
          directoryRetirements: [],
        });
      } finally {
        accepted.close();
      }

      const replayed = await cell.run(install, binding);
      assert.equal(replayed.outcome, "applied", JSON.stringify(replayed));
      assert.equal(replayed.opId, created.opId);
      assert.equal(replayed.revision, created.revision);

      const stale = await cell.run(
        {
          kind: "agent-install",
          declaration: { ...declaration, name: "Stale Agent" },
          expectedVersion: 0,
          idempotencyKey: "agent-action-stale",
        },
        binding,
      );
      assert.equal(stale.outcome, "op_rejected");
      assert.equal(stale.code, "revision_conflict");
      assert.deepEqual(stale.unmetCriteria, [
        {
          ref: "agent/entity-revision",
          failureCode: "revision_conflict",
          explain: "When supplied, expectedVersion must match the latest Agent entity revision.",
        },
      ]);

      const placeholder = await cell.run(
        {
          kind: "agent-install",
          declaration: {
            ...declaration,
            id: "placeholder-agent",
            instructions: "(To be written: this text becomes the agent's system prompt verbatim.)",
          },
          expectedVersion: 0,
          idempotencyKey: "agent-action-placeholder",
        },
        binding,
      );
      assert.equal(placeholder.outcome, "op_rejected");
      assert.equal(placeholder.code, "instructions_placeholder");
      assert.deepEqual(placeholder.unmetCriteria, [
        {
          ref: "agent/instructions-ready",
          failureCode: "instructions_placeholder",
          explain: "Agent instructions must contain authored content rather than the declaration scaffold.",
        },
      ]);

      const updated = await cell.run(
        {
          kind: "agent-install",
          declaration: { ...declaration, name: "Unified Agent Updated" },
          expectedVersion: created.revision,
          idempotencyKey: "agent-action-update",
        },
        binding,
      );
      assert.equal(updated.outcome, "applied", JSON.stringify(updated));
      assert.equal(updated.revision > created.revision, true);

      const listedAgent = await cell.run({ kind: "agent-list" }, binding),
        inspectedAgent = await cell.run({ kind: "agent-inspect", agentId: declaration.id }, binding);
      assert.deepEqual(JSON.parse(String(listedAgent.evidence)), {
        schema: "agent-list/v1",
        agents: [
          {
            schema: declaration.schema,
            id: declaration.id,
            name: "Unified Agent Updated",
            runtimes: declaration.runtimes,
            hostAccess: "operator",
            hostAccessSource: "default",
            layer: "user",
            source: "agents/unified-agent.json",
          },
        ],
        status: "ready",
        watermark: updated.revision,
        sourceRevision: updated.revision,
      });
      assert.deepEqual(JSON.parse(String(inspectedAgent.evidence)), {
        schema: "agent-inspection/v1",
        runtimeCapabilities: declaration.runtimes.map(({ type: kindId }) => ({ kindId, steerSupported: true })),
        workspaceRevision: updated.revision,
        hostAccess: "operator",
        hostAccessSource: "default",
        agent: { ...declaration, name: "Unified Agent Updated" },
        status: "ready",
        watermark: updated.revision,
        sourceRevision: updated.revision,
      });
      const versionMatch = String(inspectedAgent.summary).match(/expected-version=(\d+)/u);
      assert.ok(
        versionMatch,
        `inspectedAgent.summary must state expected-version for deletion fencing: ${String(inspectedAgent.summary)}`,
      );
      const inspectedExpectedVersion = Number(versionMatch[1]);
      assert.equal(inspectedExpectedVersion, updated.revision);

      const squad = await cell.run(
        {
          kind: "squad-install",
          declaration: {
            schema: "squad-declaration/v1",
            id: "unified-squad",
            name: "Unified Squad",
            leader: declaration.id,
            workers: [declaration.id],
            leaderTurnBudget: 4,
            roster: "# Unified Squad\n\nUnified Agent leads.",
          },
          expectedVersion: 0,
          idempotencyKey: "squad-action-install",
        },
        binding,
      );
      assert.equal(squad.outcome, "applied", JSON.stringify(squad));
      const inspectedSquad = await cell.run({ kind: "squad-inspect", squadId: "unified-squad" }, binding);
      assert.match(
        String(inspectedSquad.summary),
        /expected-version=\d+/u,
        `inspectedSquad.summary must state expected-version: ${String(inspectedSquad.summary)}`,
      );
      const squadStore = openSqliteEventStore({
        repoId: workspaceId("agent-action"),
        rootInput: rootDir,
        readOnly: true,
      });
      try {
        const event = squadStore.event(squad.opId);
        assert.equal(event?.type, "entity_upserted");
        if (event?.type !== "entity_upserted") throw new Error("accepted Squad event is not an upsert");
        assert.equal(event.payload.ownedContent.ownerRef, "squad/unified-squad");
        assert.equal(event.payload.ownedContent.schemaId, "squad-declaration/v1");
      } finally {
        squadStore.close();
      }

      // The Squad's leader and worker both name this Agent, and historical dispatches count too: deletion
      // must name the real references and the retire route instead of collapsing to an invalid_store.
      const referencedDelete = await cell.run(
        {
          kind: "agent-delete",
          agentId: declaration.id,
          expectedVersion: updated.revision,
          reason: "Delete an Agent the test Squad still references.",
          idempotencyKey: "agent-action-delete-referenced",
        },
        binding,
      );
      assert.equal(referencedDelete.outcome, "op_rejected", JSON.stringify(referencedDelete));
      assert.equal(referencedDelete.code, "agent_referenced");
      assert.equal(
        referencedDelete.rejectionExplanation,
        "Agent unified-agent is still referenced (squad: 2). " +
          "Retire it with `ha agent retire unified-agent --successor <agent-id>` instead.",
      );
      assert.deepEqual(referencedDelete.unmetCriteria, [
        {
          ref: "agent/no-references",
          failureCode: "agent_referenced",
          explain: "The Agent has no active dispatches, Squads, Schedules, or Relations at the canonical cut.",
        },
      ]);

      const deleteSquad = {
          kind: "squad-delete",
          squadId: "unified-squad",
          expectedVersion: squad.revision,
          reason: "Retire the test Squad current view.",
          idempotencyKey: "squad-action-delete",
        },
        refusedSquad = await cell.run(deleteSquad, unauthorized);
      assert.equal(refusedSquad.outcome, "op_rejected", JSON.stringify(refusedSquad));
      assert.equal(refusedSquad.authorizationDecision?.outcome, "denied", JSON.stringify(refusedSquad));
      assert.equal(refusedSquad.authorizationDecision?.policyRef, "authorization-provider@1");
      const deletedSquad = await cell.run(deleteSquad, binding);
      assert.equal(deletedSquad.outcome, "applied", JSON.stringify(deletedSquad));
      assert.deepEqual(deletedSquad.effects, ["entity-event/entity_deleted"]);
      const replayedSquadDelete = await cell.run(deleteSquad, binding);
      assert.equal(replayedSquadDelete.opId, deletedSquad.opId);
      assert.equal(replayedSquadDelete.revision, deletedSquad.revision);

      const deleteAgent = {
          kind: "agent-delete",
          agentId: declaration.id,
          expectedVersion: inspectedExpectedVersion,
          reason: "Retire the test Agent current view.",
          idempotencyKey: "agent-action-delete",
        },
        refusedAgent = await cell.run(deleteAgent, unauthorized);
      assert.equal(refusedAgent.outcome, "op_rejected", JSON.stringify(refusedAgent));
      assert.equal(refusedAgent.authorizationDecision?.outcome, "denied", JSON.stringify(refusedAgent));
      assert.equal(refusedAgent.authorizationDecision?.policyRef, "authorization-provider@1");
      const deleted = await cell.run(deleteAgent, binding);
      assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));
      assert.deepEqual(deleted.effects, ["entity-event/entity_deleted"]);
      await waitForFixturePublication(cell, deleted.opId, binding);
      const replayedDelete = await cell.run(deleteAgent, binding);
      assert.equal(replayedDelete.opId, deleted.opId);
      assert.equal(replayedDelete.revision, deleted.revision);
      const deletedCommitSha = git(rootDir, "rev-parse", "HEAD");
      const deletedPaths = git(
        rootDir,
        "diff-tree",
        "--no-commit-id",
        "--name-only",
        "-r",
        String(deletedCommitSha),
      ).split("\n");
      assert.equal(deletedPaths.includes("harness/events/segments/manifest.json"), true);
      assert.equal(deletedPaths.includes("harness/agents/unified-agent.json"), true);
      assert.equal(
        JSON.parse(git(rootDir, "show", `${deletedCommitSha}:harness/events/segments/manifest.json`)).cut.revision,
        deleted.revision,
      );
      const deletedStore = openSqliteEventStore({
        repoId: workspaceId("agent-action"),
        rootInput: rootDir,
        readOnly: true,
      });
      try {
        const deletedEvent = deletedStore.event(deleted.opId),
          originalEvent = deletedStore.event(created.opId);
        assert.equal(deletedEvent?.type, "entity_deleted");
        if (deletedEvent?.type !== "entity_deleted" || originalEvent?.type !== "entity_upserted")
          throw new Error("Agent CRUD history is incomplete");
        assert.deepEqual(deletedEvent.payload.ownedContent.retirements, [
          {
            path: "agents/unified-agent.json",
            baseBlobSha256: deletedEvent.payload.ownedContent.retirements[0]?.baseBlobSha256,
          },
        ]);
        assert.deepEqual(
          deletedStore.readContentObject(originalEvent.payload.declarationDocumentClaim.sha256),
          Buffer.from(`${JSON.stringify(declaration, null, 2)}\n`),
        );
      } finally {
        deletedStore.close();
      }

      const listed = await cell.run({ kind: "agent-list" }, binding);
      assert.deepEqual(JSON.parse(String(listed.evidence)).agents, []);
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("Agent install accepts a single declaration file as the package source", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-action-file-"));
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId: workspaceId("agent-action-file"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "agent-action-file-test",
    });
    try {
      const packageSource = path.join(rootDir, "solo-agent.json");
      writeFileSync(packageSource, `${JSON.stringify(declaration, null, 2)}\n`);
      const preview = await cell.run(
        {
          kind: "agent-install",
          packageSource,
          dryRun: true,
          expectedVersion: 0,
          idempotencyKey: "agent-action-file-preview",
        },
        binding,
      );
      assert.equal(preview.outcome, "pending");
      const created = await cell.run(
        {
          kind: "agent-install",
          packageSource,
          expectedVersion: 0,
          idempotencyKey: "agent-action-file-install",
        },
        binding,
      );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      const listed = await cell.run({ kind: "agent-list" }, binding);
      assert.deepEqual(
        JSON.parse(String(listed.evidence)).agents.map(({ id }: { id: string }) => id),
        [declaration.id],
      );
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("Agent retire publishes lifecycle state, is idempotent by operation, and blocks reinstallation", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-retire-"));
    initRepo(rootDir);
    let cell = await openRepoCell({
      repoId: workspaceId("agent-retire"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "agent-retire-test",
    });
    try {
      const installed = await cell.run(
        { kind: "agent-install", declaration, expectedVersion: 0, idempotencyKey: "retire-install" },
        binding,
      );
      assert.equal(installed.outcome, "applied", JSON.stringify(installed));
      const squad = {
        schema: "squad-declaration/v1",
        id: "retired-member-squad",
        name: "Retired member",
        leader: declaration.id,
        workers: [declaration.id],
        leaderTurnBudget: 1,
        roster: "This squad retains its retired member identity.",
      };
      assert.equal((await cell.run({ kind: "squad-install", declaration: squad }, binding)).outcome, "applied");
      const retired = await cell.run(
        {
          kind: "agent-retire",
          agentId: declaration.id,
          reason: "No longer accepting new claims.",
          successor: "replacement-agent",
          idempotencyKey: "retire-agent",
        },
        binding,
      );
      assert.equal(retired.outcome, "applied", JSON.stringify(retired));
      assert.deepEqual(retired.effects, ["entity-event/agent_retired"]);
      const eventStore = openSqliteEventStore({
        repoId: workspaceId("agent-retire"),
        rootInput: rootDir,
        readOnly: true,
      });
      try {
        const event = eventStore.event(retired.opId);
        assert.equal(event?.type, "agent_retired");
        if (event?.type === "agent_retired") assert.equal(event.payload.successor, "replacement-agent");
        const stored = openEntityStore(rootDir).get("agent", declaration.id);
        assert.equal((stored?.value as { lifecycleState: string }).lifecycleState, "retired");
      } finally {
        eventStore.close();
      }
      const listed = await cell.run({ kind: "agent-list" }, binding);
      const row = JSON.parse(String(listed.evidence)).agents[0];
      assert.equal(row.lifecycleState, "retired", JSON.stringify(row));
      assert.equal(row.retirement.reason, "No longer accepting new claims.");
      assert.equal(row.retirement.successor, "replacement-agent");
      assert.match(
        renderEvidencePayload(JSON.parse(String(listed.evidence))),
        /retired\t.*successor=replacement-agent\treason=No longer accepting new claims/u,
      );
      const inspected = await cell.run({ kind: "agent-inspect", agentId: declaration.id }, binding);
      assert.equal(inspected.outcome, "applied", JSON.stringify(inspected));
      const agent = JSON.parse(String(inspected.evidence)).agent;
      assert.deepEqual(agent, { ...declaration, lifecycleState: "retired", retirement: row.retirement });
      assert.throws(
        () => assertAgentDispatchable(readAgentDeclaration({ rootDir, agentId: declaration.id })),
        (error: unknown) => {
          assert.equal((error as { code?: string }).code, "agent_retired");
          assert.match((error as Error).message, /replacement-agent/u);
          return true;
        },
      );
      await assert.rejects(
        () =>
          cell.spawnRuntime(
            {
              agentId: declaration.id,
              runtimeInstanceId: "unused-instance",
              prompt: "Preview retired agent dispatch",
              cwd: { scope: "repo-root" },
              dryRun: true,
              dispatchKey: "retired-preview",
            },
            binding,
          ),
        (error: unknown) =>
          (error as { code?: string }).code === "agent_retired" && /replacement-agent/u.test((error as Error).message),
      );
      await waitForFixturePublication(cell, retired.opId, binding);
      assert.deepEqual(
        JSON.parse(readFileSync(path.join(rootDir, "harness/agents/unified-agent.json"), "utf8")),
        declaration,
      );
      assert.equal((await cell.run({ kind: "squad-inspect", squadId: squad.id }, binding)).outcome, "applied");
      const repeated = await cell.run(
        {
          kind: "agent-retire",
          agentId: declaration.id,
          reason: "No longer accepting new claims.",
          successor: "replacement-agent",
          idempotencyKey: "retire-agent",
        },
        binding,
      );
      assert.equal(repeated.outcome, "op_rejected", JSON.stringify(repeated));
      assert.equal(repeated.code, "agent_retired");
      const revived = await cell.run(
        { kind: "agent-install", declaration, idempotencyKey: "retire-reinstall" },
        binding,
      );
      assert.equal(revived.outcome, "op_rejected", JSON.stringify(revived));
      assert.equal(revived.code, "agent_retired");
      await cell.close();
      const stale = new DatabaseSync(defaultLifecycleTaskProjectionPath(rootDir));
      stale.exec("UPDATE projection_meta SET schema_version = 32 WHERE singleton = 1");
      stale.exec(
        "UPDATE entity_projection SET value_json = json_remove(value_json, '$.retirement') WHERE entity_kind = 'agent'",
      );
      stale.close();
      cell = await openRepoCell({
        repoId: workspaceId("agent-retire"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "agent-retire-reopened",
      });
      const replayed = await cell.run({ kind: "agent-inspect", agentId: declaration.id }, binding);
      assert.equal(replayed.outcome, "applied", JSON.stringify(replayed));
      assert.deepEqual(JSON.parse(String(replayed.evidence)).agent, agent);
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("configured Agents are rejected by the center dispatch gate", () => {
    assert.throws(
      () => assertAgentDispatchable({ ...declaration, lifecycleState: "configured" }),
      (error: unknown) => error instanceof Error && (error as { code?: string }).code === "agent_not_active",
    );
  });

  test("inspect and list answer a stored declaration the current schema rejects with the field-level issue", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-invalid-declaration-"));
    initRepo(rootDir);
    const open = () =>
      openRepoCell({
        repoId: workspaceId("agent-invalid-declaration"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "agent-invalid-declaration-test",
      });
    let cell = await open();
    try {
      const created = await cell.run(
        { kind: "agent-install", declaration, expectedVersion: 0, idempotencyKey: "invalid-declaration-install" },
        binding,
      );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      const squad = await cell.run(
        {
          kind: "squad-install",
          declaration: {
            schema: "squad-declaration/v1",
            id: "schema-shifted-squad",
            name: "Schema Shifted Squad",
            leader: declaration.id,
            workers: [declaration.id],
            leaderTurnBudget: 4,
            roster: "# Schema Shifted Squad\n\nUnified Agent leads.",
          },
          expectedVersion: 0,
          idempotencyKey: "invalid-declaration-squad-install",
        },
        binding,
      );
      assert.equal(squad.outcome, "applied", JSON.stringify(squad));
      await waitForFixturePublication(cell, squad.opId, binding);
      await cell.close();
      // A declaration the current schema rejects, as left by a schema change that retired a field.
      const stale = new DatabaseSync(defaultLifecycleTaskProjectionPath(rootDir));
      stale.exec("UPDATE entity_projection SET value_json = json_set(value_json, '$.fallback', 'retired') ");
      stale.close();
      cell = await open();

      const inspected = await cell.run({ kind: "agent-inspect", agentId: declaration.id }, binding);
      assert.equal(inspected.outcome, "op_rejected", JSON.stringify(inspected));
      assert.equal(inspected.code, "agent_declaration_invalid");
      assert.match(String(inspected.rejectionExplanation), /field "fallback" is unknown; remove it/u);
      assert.match(
        String(inspected.rejectionExplanation),
        /ha agent install --source harness\/agents\/unified-agent\.json/u,
      );
      assert.deepEqual(inspected.unmetCriteria, [
        {
          ref: "agent/declaration-schema",
          failureCode: "agent_declaration_invalid",
          explain: "The stored Agent declaration satisfies agent-declaration/v1 at the canonical cut.",
        },
      ]);

      const listed = await cell.run({ kind: "agent-list" }, binding);
      assert.equal(listed.outcome, "applied", JSON.stringify(listed));
      const row = JSON.parse(String(listed.evidence)).agents[0];
      assert.equal(row.state, "invalid", JSON.stringify(row));
      assert.equal(row.error.hint, inspected.rejectionExplanation);
      assert.match(
        renderEvidencePayload(JSON.parse(String(listed.evidence))),
        /unified-agent\tuser\tinvalid.*field "fallback" is unknown; remove it/u,
      );

      const inspectedSquad = await cell.run({ kind: "squad-inspect", squadId: "schema-shifted-squad" }, binding);
      assert.equal(inspectedSquad.outcome, "op_rejected", JSON.stringify(inspectedSquad));
      assert.equal(inspectedSquad.code, "squad_declaration_invalid");
      assert.match(String(inspectedSquad.rejectionExplanation), /field "fallback" is unknown; remove it/u);
      assert.match(
        String(inspectedSquad.rejectionExplanation),
        /ha squad install --source harness\/squads\/schema-shifted-squad\.json/u,
      );
      assert.deepEqual(inspectedSquad.unmetCriteria, [
        {
          ref: "squad/declaration-schema",
          failureCode: "squad_declaration_invalid",
          explain: "The stored Squad declaration satisfies squad-declaration/v1 at the canonical cut.",
        },
      ]);
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("Agent deletion reports a dispatch header reference even without taskId", () => {
    const entityStore = {
      get: () => ({
        kind: "agent",
        id: declaration.id,
        value: declaration,
        documentPath: "agents/unified-agent.json",
        documentSha256: "sha256:document",
        workspaceRevision: 3,
      }),
    } as never;
    assert.throws(
      () =>
        prepareAgentEntityDelete({
          action: { kind: "agent-delete", agentId: declaration.id, expectedVersion: 3, reason: "remove" },
          entityStore,
          projection: {
            countRuntimeDispatchesByAgent: () => 1,
            listEntities: () => [],
            readRelationQuery: () => ({ rows: [] }),
          },
        }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "agent_referenced");
        assert.deepEqual((error as { references?: unknown }).references, [{ kind: "dispatch", count: 1 }]);
        return true;
      },
    );
  });

  test("owned-content objects preserve raw bytes and reject absent or oversized content", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-owned-content-")),
      repoId = workspaceId("entity-owned-content"),
      bytes = Uint8Array.from([0x00, 0xff, 0x80, 0x0a]),
      sha256 = sha256Bytes(bytes),
      base = compileEntityUpsert({
        entityKind: "agent",
        entity: declaration,
        eventId: "event-owned-content-binary",
        opId: "op-owned-content-binary",
        workspaceRevision: 1,
        actor: binding.actor,
        source: binding.source,
        occurredAt: "2026-09-09T00:00:00.000Z",
      }),
      event = {
        ...base.event,
        payload: {
          ...base.event.payload,
          declarationDocumentClaim: {
            ...base.event.payload.declarationDocumentClaim,
            sha256,
            size: bytes.byteLength,
          },
          // The compiled manifest, re-pointed at the raw bytes this case appends by hand.
          ownedContent: {
            ...base.event.payload.ownedContent,
            content: [{ sha256, byteLength: bytes.byteLength, mediaType: "application/json" }],
            bindings: base.event.payload.ownedContent.bindings.map((held) => ({ ...held, contentSha256: sha256 })),
          },
        },
      },
      fence = { repoId, holder: "owned-content-test", epoch: 1 },
      intent = {
        opId: event.opId,
        intentDigest: `sha256:${"1".repeat(64)}` as const,
        summary: "raw owned content",
      };
    activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
    const store = openSqliteEventStore({ repoId, rootInput: rootDir });
    try {
      store.claimWriter(fence);
      assert.throws(
        () => store.appendCommand({ fence, intent, events: [event], blobs: [] }),
        /content object .* is missing/u,
      );
      assert.equal(store.revision(), 0);
      assert.equal(store.outcome(event.opId), null);
      store.appendCommand({
        fence,
        intent,
        events: [event],
        blobs: [{ sha256, size: bytes.byteLength, mediaType: "application/json", body: bytes }],
      });
      assert.deepEqual(store.readContentObject(sha256), Buffer.from(bytes));
      const secondEvent = {
        ...event,
        eventId: "event-owned-content-binary-reuse",
        opId: "op-owned-content-binary-reuse",
        workspaceRevision: 2,
      };
      store.appendCommand({
        fence,
        intent: {
          opId: secondEvent.opId,
          intentDigest: `sha256:${"2".repeat(64)}`,
          summary: "reuse raw owned content",
        },
        events: [secondEvent],
        blobs: [],
      });
      assert.equal(store.revision(), 2);
    } finally {
      store.close();
      removeTempRepository(rootDir);
    }
  });

  test("RepoCell fixtures preserve an unnamed local caller's missing authority", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-action-no-authority-")),
      repoId = workspaceId("agent-action-no-authority");
    initRepo(rootDir);
    const cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "no-authority-test" }),
      reader = makeTaskEventReader({ repoId, rootDir });
    try {
      const local = { actor: binding.actor, source: "local" as const };
      for (const caller of [local, { ...local, identityAuthorization: undefined }]) {
        const denied = await cell.run({ kind: "agent-install", declaration }, caller);
        assert.equal(denied.code, "authorization_denied", JSON.stringify(denied));
        assert.equal(denied.authorizationDecision?.outcome, "denied");
        assert.equal(denied.acceptance, null);
        assert.equal(reader.readEvent(denied.opId), null);
      }
      const allowed = await cell.run({ kind: "agent-install", declaration }, binding);
      assert.equal(allowed.outcome, "applied", JSON.stringify(allowed));
    } finally {
      await reader.drain();
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("an explicit same-kind instance pool does not report an ambiguous Agent install", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-install-warning-"));
    initRepo(rootDir);
    // Two enabled instances of one kind, model spelled in different case: exactly the choice the
    // declaration below leaves open.
    const cell = await openRepoCell({
      repoId: workspaceId("agent-install-warning"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "agent-install-warning-test",
      runtimeInstances: () =>
        [
          { instanceId: "ds-bailian", models: ["deepseek-v4.1-flash"] },
          { instanceId: "ds-harness-api", models: ["Deepseek-V4.1-Flash"] },
        ].map(({ instanceId, models }) => ({
          schemaVersion: 2,
          instanceId,
          name: instanceId,
          kindId: "deepseek-harness",
          installationId: "deepseek-harness-install",
          providerId: "deepseek",
          models: [...models],
          defaultModel: models[0]!,
          enabled: true,
          permissionMode: "workspace-write",
          authMode: "api-key",
          authState: "configured",
          authReadiness: { status: "ready", code: null, hint: null },
          isolationState: "enforced",
        })),
    });
    try {
      const installed = await cell.run(
        {
          kind: "agent-install",
          declaration: {
            ...declaration,
            runtimes: [{ type: "deepseek-harness", model: "deepseek-v4.1-flash" }],
          },
          idempotencyKey: "ambiguous-install",
        },
        binding,
      );
      assert.equal(installed.outcome, "applied", JSON.stringify(installed));
      // dec_DA1602487428A58E8B446ECE38/CH3 makes an enabled same-kind pool explicit intent.
      assert.deepEqual(installed.warnings ?? [], []);
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("agent list and inspect state the effective host access and whether it is declared", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-host-access-"));
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId: workspaceId("agent-host-access"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "agent-host-access-test",
    });
    try {
      const declarations = [
        { id: "default-agent", hostAccess: undefined },
        { id: "isolated-agent", hostAccess: "isolated" },
        { id: "bypass-agent", hostAccess: "bypass" },
      ] as const;
      for (const { id, hostAccess } of declarations) {
        const created = await cell.run(
          {
            kind: "agent-install",
            declaration: {
              ...declaration,
              id,
              name: id,
              ...(hostAccess === undefined ? {} : { hostAccess }),
            },
            expectedVersion: 0,
            idempotencyKey: `host-access-${id}`,
          },
          binding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, binding);
      }

      const listed = await cell.run({ kind: "agent-list" }, binding),
        rows = new Map(
          (JSON.parse(String(listed.evidence)) as { agents: readonly Record<string, unknown>[] }).agents.map((row) => [
            String(row.id),
            row,
          ]),
        );
      assert.equal(rows.get("default-agent")?.hostAccess, "operator");
      assert.equal(rows.get("default-agent")?.hostAccessSource, "default");
      assert.equal(rows.get("isolated-agent")?.hostAccess, "isolated");
      assert.equal(rows.get("isolated-agent")?.hostAccessSource, "declared");
      assert.equal(rows.get("bypass-agent")?.hostAccess, "bypass");
      assert.equal(rows.get("bypass-agent")?.hostAccessSource, "declared");
      // The generic CLI renderer keeps the default marker legible in `ha agent list`.
      assert.match(renderEvidencePayload(JSON.parse(String(listed.evidence))), /operator\tdefault/u);

      for (const { id, hostAccess } of declarations) {
        const inspected = await cell.run({ kind: "agent-inspect", agentId: id }, binding),
          evidence = JSON.parse(String(inspected.evidence)) as {
            readonly hostAccess: string;
            readonly hostAccessSource: string;
          },
          rendered = renderEvidencePayload(evidence);
        assert.equal(evidence.hostAccess, hostAccess ?? "operator", id);
        assert.equal(evidence.hostAccessSource, hostAccess === undefined ? "default" : "declared", id);
        assert.match(rendered, new RegExp(`hostAccess=${hostAccess ?? "operator"}`, "u"), id);
        assert.match(
          rendered,
          new RegExp(`hostAccessSource=${hostAccess === undefined ? "default" : "declared"}`, "u"),
          id,
        );
      }
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  describe("agent-rollback", () => {
    /**
     * A rollback is "install this retained body again", so it must reuse the install action's own
     * guarantees: a new revision, the exact target bytes, the expectedVersion fence, and the retired
     * refusal. These tests drive that action directly (the CLI composes the same call) and pin the
     * three outcomes the design's acceptance list names.
     */

    const binding = withPolicyGroup(
        { actor: { principal: { personId: "person-rollback" }, executor: null }, source: "local" as const },
        "contributor",
      ),
      base = {
        schema: "agent-declaration/v1",
        id: "rollback-agent",
        name: "Rollback Agent",
        instructions: "v1 instructions",
        runtimes: [{ type: "codex" }],
      };

    async function withCell(
      run: (context: {
        readonly rootDir: string;
        readonly cell: Awaited<ReturnType<typeof openRepoCell>>;
      }) => Promise<void>,
    ): Promise<void> {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-rollback-"));
      initRepo(rootDir);
      const cell = await openRepoCell({
        repoId: workspaceId("agent-rollback"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "agent-rollback-test",
      });
      try {
        await run({ rootDir, cell });
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    }

    test("a rollback produces a new revision whose body digest equals the target version", async () => {
      await withCell(async ({ cell }) => {
        const first = await cell.run(
            { kind: "agent-install", declaration: base, expectedVersion: 0, idempotencyKey: "rb-v1" },
            binding,
          ),
          second = await cell.run(
            {
              kind: "agent-install",
              declaration: { ...base, instructions: "v2 instructions" },
              expectedVersion: first.revision,
              idempotencyKey: "rb-v2",
            },
            binding,
          );
        assert.equal(first.outcome, "applied", JSON.stringify(first));
        assert.equal(second.outcome, "applied", JSON.stringify(second));
        const historyBefore = await ports(cell).history(base.id),
          target = historyBefore.versions.find((row) => row.revision === first.revision);
        assert.ok(target, "the first version is in history");

        // The rollback: read the retained body of the target revision and install it again with the
        // fence the caller holds. Nothing new is invented — this is the same install action.
        const version = await ports(cell).version(base.id, first.revision),
          rolled = await cell.run(
            {
              kind: "agent-install",
              declaration: version.declaration,
              expectedVersion: historyBefore.revision,
              idempotencyKey: `agent-rollback:${base.id}:${first.revision}:${historyBefore.revision}`,
            },
            binding,
          );
        assert.equal(rolled.outcome, "applied", JSON.stringify(rolled));
        assert.equal(rolled.revision, second.revision + 1, "the rollback advances the revision by one");
        const historyAfter = await ports(cell).history(base.id),
          newest = historyAfter.versions[0]!;
        assert.equal(newest.revision, rolled.revision);
        assert.equal(newest.sha256, target.sha256, "the rolled-back body is byte-identical to the target");
        assert.equal(
          historyAfter.versions.length,
          historyBefore.versions.length + 1,
          "history grows; it is not replaced",
        );
        assert.equal(
          (await ports(cell).version(base.id, rolled.revision)).declaration.instructions,
          "v1 instructions",
          "the live declaration is the old body",
        );
      });
    });

    test("a stale expectedVersion is rejected as revision_conflict and leaves the live body alone", async () => {
      await withCell(async ({ cell }) => {
        const first = await cell.run(
            { kind: "agent-install", declaration: base, expectedVersion: 0, idempotencyKey: "fence-v1" },
            binding,
          ),
          second = await cell.run(
            {
              kind: "agent-install",
              declaration: { ...base, instructions: "v2 instructions" },
              expectedVersion: first.revision,
              idempotencyKey: "fence-v2",
            },
            binding,
          );
        assert.equal(second.outcome, "applied", JSON.stringify(second));
        const version = await ports(cell).version(base.id, first.revision),
          history = await ports(cell).history(base.id),
          stale = await cell.run(
            {
              kind: "agent-install",
              declaration: version.declaration,
              // The caller still holds the revision it read before the second write landed.
              expectedVersion: first.revision,
              idempotencyKey: `agent-rollback-stale:${first.revision}`,
            },
            binding,
          );
        assert.equal(stale.outcome, "op_rejected", JSON.stringify(stale));
        assert.equal(stale.code, "revision_conflict");
        assert.match(
          String(stale.rejectionExplanation ?? ""),
          new RegExp(`expected revision ${first.revision}, current revision is ${second.revision}`, "u"),
          "the conflict names both the held and the current revision",
        );
        const after = await ports(cell).history(base.id);
        assert.equal(after.revision, history.revision, "no revision moved");
        assert.equal(after.versions.length, history.versions.length, "no version was appended");
        assert.equal(
          (await ports(cell).version(base.id, after.revision)).declaration.instructions,
          "v2 instructions",
          "the live body is still the newer one",
        );
      });
    });

    test("a retired agent refuses a rollback through the install lifecycle gate", async () => {
      await withCell(async ({ cell }) => {
        const installed = await cell.run(
            { kind: "agent-install", declaration: base, expectedVersion: 0, idempotencyKey: "retire-rollback-v1" },
            binding,
          ),
          target = await ports(cell).version(base.id, installed.revision),
          retired = await cell.run(
            { kind: "agent-retire", agentId: base.id, reason: "superseded", idempotencyKey: "retire-rollback" },
            binding,
          );
        assert.equal(retired.outcome, "applied", JSON.stringify(retired));
        const refused = await cell.run(
          {
            kind: "agent-install",
            declaration: target.declaration,
            expectedVersion: installed.revision,
            idempotencyKey: "rollback-after-retire",
          },
          binding,
        );
        assert.equal(refused.outcome, "op_rejected", JSON.stringify(refused));
        assert.equal(refused.code, "agent_retired");
      });
    });

    test("rolling back to the live body is a no-op the caller can detect before writing", async () => {
      await withCell(async ({ cell }) => {
        const installed = await cell.run(
            { kind: "agent-install", declaration: base, expectedVersion: 0, idempotencyKey: "noop-v1" },
            binding,
          ),
          history = await ports(cell).history(base.id),
          live = await ports(cell).version(base.id, installed.revision);
        // The install action cannot express this: a byte-identical body still appends and still moves
        // the revision (measured in the design, §1.6①). The rollback command must stop before calling
        // it, and these are the two facts it compares.
        assert.equal(live.current.revision, installed.revision);
        assert.equal(live.current.sha256, live.version.sha256);
        // And if the caller does submit it anyway, that is exactly the fence-invalidating write the
        // no-op check exists to prevent.
        const submitted = await cell.run(
          {
            kind: "agent-install",
            declaration: live.declaration,
            expectedVersion: history.revision,
            idempotencyKey: "noop-submitted",
          },
          binding,
        );
        assert.equal(submitted.outcome, "applied", "the install action does write an identical body");
        assert.equal(submitted.revision, installed.revision + 1, "and that write moves the revision");
      });
    });

    /** The served read surface, so these tests exercise the same path the CLI and GUI do. */
    function ports(cell: Awaited<ReturnType<typeof openRepoCell>>) {
      return {
        history: async (agentId: string, limit?: number) =>
          parseDaemonReadResult(
            "repo.agent.history.read",
            await cell.read("repo.agent.history.read", { agentId, ...(limit === undefined ? {} : { limit }) }),
          ),
        version: async (agentId: string, revision: number) =>
          parseDaemonReadResult(
            "repo.agent.version.read",
            await cell.read("repo.agent.version.read", { agentId, revision }),
          ),
      };
    }
  });
});

// --- Consolidated from agent-scope.integration.test.ts ---
describe("agent-scope", () => {
  const cases = createAgentScopeCases();
  test("local Agents avoid the shared event stream and share/unshare through the canonical writer", cases.case0);
  test("local dryRun writes nothing and enforces instructions-ready compile validation (F-DRY)", cases.case1);
  test(
    "unshare requires agent-delete policy, compensates pre-commit rejections, and supports local delete (F-DELETE-AUTH, F-UNSHARE, F-LOCAL-CRUD)",
    cases.case2,
  );
  test(
    "unshare retains local copy when shared delete is durable-pending or throws after commit (F-UNSHARE)",
    cases.case3,
  );
  test("registered daemon host passes userRoot end-to-end for local Agents (F-ROOT)", cases.case4);
  test(
    "headless remote-center accepts shared agent-install from fleet edge and rejects when no fleet instance matches",
    { timeout: 60_000 },
    cases.case5,
  );
  test(
    "standalone local mode and edge local scope reject incompatible runtime instances",
    { timeout: 60_000 },
    cases.case6,
  );
  test(
    "remote-edge share forwards to center fleet validation when only another fleet node provides the runtime (F-AGENT-SHARE-EDGE-PREFLIGHT)",
    { timeout: 60_000 },
    cases.case7,
  );
});
// --- Consolidated from agent-dispatch-context.test.ts ---
describe("agent-dispatch-context", () => {
  const cases = createAgentDispatchContextCases();
  test("task-bound dispatch injects the work, deriving decision, and evidence facts", cases.case0);
  test("a portable Agent dispatches in a repository whose skills live in repository Settings", cases.case1);
  test("artifact task cwd stays in its package while permissions follow request, agent and provider", cases.case2);
  test("dry-run preview returns the injected prompt byte-for-byte with zero dispatch side effects", cases.case3);
  test("oversized CJK causal context stays inside the byte budget on a real dispatch", cases.case4);
  test("a dispatch whose declaration mounts self-iteration carries the closeout step; others do not", cases.case5);
});
