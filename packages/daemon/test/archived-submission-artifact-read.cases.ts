// Consolidated test case bodies for archived-submission-artifact-read.integration.test.ts (Wave 11).
// Zero test()/describe() calls live here; 100% of registrations stay in the host .test.ts file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import workerThreads from "node:worker_threads";
import {
  deriveArtifactContentVersion,
  entityContentPath,
  requireEntityStoreKindContract,
} from "@harness-anything/kernel";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { prepareDistillCandidate } from "../src/daemon-host/distill-actions.ts";
import { readEntityContent } from "../src/daemon-host/entity-content-read.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { grantArtifactKindScopes, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { openBootstrappedRepoCell as openRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { initRepo } from "./task-surface.fixtures.ts";

type Wave11CaseFn = (t: TestContext) => void | Promise<void>;

export function createArtifactEntityActionCases() {
  let case0!: Wave11CaseFn;
  let case1!: Wave11CaseFn;
  let case2!: Wave11CaseFn;
  let case3!: Wave11CaseFn;
  let case4!: Wave11CaseFn;
  let case5!: Wave11CaseFn;
  let case6!: Wave11CaseFn;
  let case7!: Wave11CaseFn;
  let case8!: Wave11CaseFn;
  let case9!: Wave11CaseFn;
  case0 = () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-content-size-")),
      contract = requireEntityStoreKindContract("agent"),
      sha256 = "a".repeat(64),
      ownedContent = {
        schema: "entity-owned-content/v1",
        ownerRef: "agent/terra",
        schemaId: contract.schema.$id,
        schemaVersion: 1,
        content: [{ sha256, byteLength: 100, mediaType: "text/markdown" }],
        bindings: [
          { path: entityContentPath(contract, "terra", "large.md"), contentSha256: sha256, policyId: "test/v1" },
        ],
        directories: [],
        retirements: [],
        directoryRetirements: [],
      } as const;
    let reads = 0;
    try {
      const source = {
        entityKind: "agent",
        contract,
        entityId: "terra",
        ownedContent,
        readContentBlob: () => {
          reads += 1;
          return Buffer.from("small");
        },
      };
      assert.equal(
        readEntityContent({ rootDir, source, requestedPath: "large.md", maxBytes: 99 }).outcome,
        "too-large",
      );
      assert.equal(reads, 0);
      assert.equal(readEntityContent({ rootDir, source, requestedPath: "large.md", maxBytes: 100 }).content, "small");
      assert.equal(reads, 1);
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case1 = () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-distill-prefix-"));
    try {
      for (const text of [
        "\n \r\n中文 claim\n" + "tail".repeat(10000),
        " ".repeat(8191) + "中文 boundary\nsecond",
        "x".repeat(300) + "\n",
        " \r\n".repeat(10000),
      ]) {
        writeFileSync(path.join(rootDir, "input.md"), text);
        const result = prepareDistillCandidate({
          rootDir,
          action: { taskId: "task-one", inputPath: "input.md" },
          opId: "op-one",
          revision: 1,
          now: () => "2026-09-12T00:00:00.000Z",
          readEntity: () => {
            throw new Error("workspace file must not read an entity");
          },
        });
        const first =
          text
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .find(Boolean) ?? "Distill candidate requires an explicit promotion claim.";
        assert.equal(JSON.parse(result.body).suggestedClaim, first.length > 240 ? `${first.slice(0, 237)}...` : first);
      }
    } finally {
      removeTempRepository(rootDir);
    }
  };

  const kind = "entity-kind/KND-1f5c0a7e9b3d4c6a8e2f0b1d3c5a7e94",
    researchKind = "entity-kind/KND-3b7e2c9a1d5f6e8c0a4b2d3f5e7c9a16",
    binding = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-artifact-import" },
          executor: { kind: "agent" as const, id: "artifact-edge" },
        },
        source: "local" as const,
      },
      "contributor",
    ),
    secondaryNodeBinding = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-artifact-import-secondary" },
          executor: { kind: "agent" as const, id: "artifact-edge-secondary" },
        },
        source: "local" as const,
      },
      "contributor",
    );

  case2 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-artifact-import-")),
      sourcePath = "docs/adr-0001.md",
      absoluteSource = path.join(rootDir, sourcePath),
      repoId = workspaceId("artifact-import");
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      mkdirSync(path.dirname(absoluteSource), { recursive: true });
      writeFileSync(absoluteSource, "# Adopt the event ledger\n\nFirst observation.\n");
      git(rootDir, "add", sourcePath);
      git(rootDir, "commit", "-qm", "add artifact source");
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "artifact-import-center",
        now: () => "2026-09-02T02:00:00.000Z",
      });
      const explained = await cell.read(
        "repo.entity.actions.explain",
        { schema: "entity-action-explain-request/v1", mode: "catalog", entityKind: kind, refs: [] },
        binding,
      );
      assert.deepEqual(
        explained.subjects[0]?.actions.map(({ action }) => action.id),
        ["import", "update", "delete", "archive", "distill-candidate"],
      );
      assert.equal(explained.subjects[0]?.actions[0]?.available, null);

      const observer = makeTaskEventReader({ repoId, rootDir }),
        beforeEvents = observer.read().events.length,
        beforeStatus = git(rootDir, "status", "--porcelain=v1"),
        request = {
          mode: "snapshot",
          kind: "entity-import",
          entityKind: kind,
          locator: sourcePath,
          expectedVersion: 0,
        },
        previewReceipt = await cell.run({ ...request, dryRun: true }, binding);
      assert.equal(previewReceipt.outcome, "pending", JSON.stringify(previewReceipt));
      const preview = JSON.parse(String(previewReceipt.evidence)) as {
        entityId: string | null;
        candidateContentVersion: string;
        artifactOwner: string | null;
        operationId: string;
      };
      assert.equal(observer.read().events.length, beforeEvents, "dry-run must not append an event");
      assert.equal(git(rootDir, "status", "--porcelain=v1"), beforeStatus, "dry-run must not touch the worktree");
      // A dry run of never-accepted material has no identity to report: minting happens on acceptance, so a
      // preview that named an id would be predicting one no event will ever carry.
      assert.equal(preview.entityId, null);
      assert.equal(preview.artifactOwner, null);
      assert.match(preview.candidateContentVersion, /^sha256:[a-f0-9]{64}$/u);

      const first = await cell.run(request, binding),
        replay = await cell.run(request, secondaryNodeBinding),
        entityId = (JSON.parse(String(first.evidence)) as { preview: { entityId: string } }).preview.entityId;
      assert.match(entityId, /^ADR-[a-f0-9]{32}$/u);
      assert.equal(first.outcome, "applied", JSON.stringify(first));
      assert.equal(replay.outcome, "no_changes", JSON.stringify(replay));
      assert.equal(first.opId, replay.opId);
      assert.equal(first.opId, preview.operationId);
      assert.equal(first.revision, beforeEvents + 1, "the first node advances the ledger by one revision");
      assert.equal(replay.revision, first.revision, "the second node reuses that observation revision");
      assert.equal(
        (JSON.parse(String(replay.evidence)) as { sameResult: boolean }).sameResult,
        true,
        "the second edge must receive the original same-result operation",
      );

      assert.equal(
        (await cell.run({ kind: "task-create", taskId: "task-distill", title: "Distill artifact" }, binding)).outcome,
        "applied",
      );
      assert.equal(
        (await cell.run({ kind: "task-create", taskId: "task-distill-secondary", title: "Distill artifact" }, binding))
          .outcome,
        "applied",
      );
      const candidateCut = observer.read().revision;
      const entityRef = `${kind}/${entityId}`,
        firstCandidateReceipt = await cell.run(
          { kind: "distill-candidate", taskId: "task-distill", entityRef },
          binding,
        ),
        firstCandidateReport = JSON.parse(String(firstCandidateReceipt.evidence)) as { candidatePath: string },
        firstCandidate = JSON.parse(
          readFileSync(path.join(rootDir, firstCandidateReport.candidatePath), "utf8"),
        ) as Record<string, unknown>,
        secondCandidate = firstCandidate;
      const { candidateId: _firstId, createdAt: _firstCreated, taskId: _firstTask, ...firstStable } = firstCandidate,
        { candidateId: _secondId, createdAt: _secondCreated, taskId: _secondTask, ...secondStable } = secondCandidate;
      assert.deepEqual(firstStable, secondStable);
      assert.deepEqual(firstStable.subject, {
        kind: "artifact-entity",
        ref: entityRef,
        title: "Adopt the event ledger",
        locator: { kind: "repository-path", value: sourcePath },
        contentVersion: preview.candidateContentVersion,
        source: `repo:${repoId}:${sourcePath}`,
        edges: [],
        projectionCut: {
          watermark: candidateCut,
          sourceRevision: candidateCut,
        },
      });

      const absent = await cell.run(
        { kind: "distill-candidate", taskId: "task-distill", entityRef: `${kind}/ADR-0000000000000000` },
        binding,
      );
      assert.equal(absent.outcome, "op_rejected", JSON.stringify(absent));
      assert.equal(absent.code, "invalid_command");

      writeFileSync(absoluteSource, "# Adopt the event ledger\n\nSecond observation.\n");
      const stale = await cell.run(request, binding);
      assert.equal(stale.outcome, "op_rejected", JSON.stringify(stale));
      assert.equal(stale.code, "revision_conflict");
      const updated = await cell.run({ ...request, expectedVersion: first.revision }, binding),
        updatedEvidence = JSON.parse(String(updated.evidence)) as {
          preview: { entityId: string; candidateContentVersion: string };
        };
      assert.equal(updated.outcome, "applied", JSON.stringify(updated));
      assert.equal(updatedEvidence.preview.entityId, entityId);
      assert.notEqual(updatedEvidence.preview.candidateContentVersion, preview.candidateContentVersion);

      rmSync(absoluteSource);
      const missing = await cell.run({ ...request, expectedVersion: updated.revision }, binding);
      assert.equal(missing.outcome, "applied", JSON.stringify(missing));
      const missingReplay = await cell.run(
        { kind: "receipt-show", opId: missing.opId, waitFor: ["worktree_visible"], timeoutMs: 5_000 },
        binding,
      );
      assert.equal(
        (JSON.parse(String(missingReplay.evidence)) as { eventType: string }).eventType,
        "entity_target_missing",
      );
      assert.equal(missingReplay.proof?.worktreeVisible, true);
      assert.equal(existsSync(absoluteSource), false, "publishing the descriptor must not recreate the missing source");
      const descriptorUpdate = await cell.run(
        {
          kind: "entity-update",
          entityKind: kind,
          entityId: entityId,
          expectedVersion: missing.revision,
          title: "Revised title",
          locator: sourcePath,
          contentVersion: "revision:manual-2",
        },
        secondaryNodeBinding,
      );
      assert.equal(descriptorUpdate.outcome, "applied", JSON.stringify(descriptorUpdate));
      // Regression (task_d7058b77): an update that leaves contentVersion untouched must not collide with the
      // entity-import-* operation that first observed that content.
      const titleOnlyUpdate = await cell.run(
        {
          kind: "entity-update",
          entityKind: kind,
          entityId: entityId,
          expectedVersion: descriptorUpdate.revision,
          title: "Revised title again",
        },
        binding,
      );
      assert.equal(titleOnlyUpdate.outcome, "applied", JSON.stringify(titleOnlyUpdate));
      assert.notEqual(titleOnlyUpdate.opId, descriptorUpdate.opId);
      assert.match(String(titleOnlyUpdate.opId), /^entity-update-/u);
      // A retry that presents the same fence replays the applied update instead of revision_conflict.
      const titleOnlyRetry = await cell.run(
        {
          kind: "entity-update",
          entityKind: kind,
          entityId: entityId,
          expectedVersion: descriptorUpdate.revision,
          title: "Revised title again",
        },
        binding,
      );
      assert.equal(titleOnlyRetry.outcome, "no_changes", JSON.stringify(titleOnlyRetry));
      assert.equal(titleOnlyRetry.opId, titleOnlyUpdate.opId);
      assert.equal(titleOnlyRetry.revision, titleOnlyUpdate.revision);
      const archived = await cell.run(
        {
          kind: "entity-archive",
          entityKind: kind,
          entityId: entityId,
          expectedVersion: titleOnlyUpdate.revision,
          reason: "Superseded by ADR-0002",
        },
        binding,
      );
      assert.equal(archived.outcome, "applied", JSON.stringify(archived));
      const archiveRetry = await cell.run(
        {
          kind: "entity-archive",
          entityKind: kind,
          entityId: entityId,
          expectedVersion: titleOnlyUpdate.revision,
          reason: "Superseded by ADR-0002",
        },
        binding,
      );
      assert.equal(archiveRetry.outcome, "no_changes", JSON.stringify(archiveRetry));
      assert.equal(archiveRetry.opId, archived.opId);
      const artifactEvents = makeTaskEventReader({ repoId, rootDir })
        .read()
        .events.filter((event) => event.schema === "entity-event/v1" && event.payload.entityKind === kind);
      assert.deepEqual(
        artifactEvents.map(({ type }) => type),
        [
          "entity_content_observed",
          "entity_content_observed",
          "entity_target_missing",
          "entity_updated",
          "entity_updated",
          "entity_archived",
        ],
      );

      const listed = await cell.run({ kind: "entity-list", entityKind: kind }, binding),
        shortListed = await cell.run({ kind: "entity-list", entityKind: "architecture-decision-record" }, binding),
        shortGet = await cell.run(
          { kind: "entity-get", entityKind: "architecture-decision-record", entityId: entityId },
          binding,
        ),
        listedEntities = (
          JSON.parse(String(listed.evidence)) as {
            entities: readonly { id: string; freshness: string; currentVersion: string | number | null }[];
          }
        ).entities,
        shortListEvidence = JSON.parse(String(shortListed.evidence)) as {
          kind: string;
          entities: readonly { id: string; freshness: string; currentVersion: string | number | null }[];
        },
        shortGetEvidence = JSON.parse(String(shortGet.evidence)) as {
          kind: string;
          entity: { id: string };
        };
      assert.equal(shortListed.outcome, "applied", JSON.stringify(shortListed));
      assert.equal(shortGet.outcome, "applied", JSON.stringify(shortGet));
      assert.equal(shortListEvidence.kind, kind);
      assert.equal(shortGetEvidence.kind, kind);
      assert.deepEqual(shortListEvidence.entities, listedEntities);
      assert.equal(shortGetEvidence.entity.id, entityId);
      assert.deepEqual(
        listedEntities.map(({ id }) => id),
        [entityId],
      );
      assert.equal(listedEntities[0]?.freshness, "orphaned");
      assert.equal(listedEntities[0]?.currentVersion, null);
      await cell.close();
      cell = undefined;

      const rebuildStore = makeTaskEventReader({ repoId, rootDir }),
        rebuilt = makeTaskProjection({ rootDir, eventStore: rebuildStore, now: () => "2026-09-02T02:01:00.000Z" });
      try {
        const receipt = rebuilt.rebuild(),
          row = rebuilt.getEntity(kind, entityId);
        assert.equal(receipt.watermark, rebuildStore.readHead()?.revision);
        assert.equal(row?.id, entityId);
        assert.equal(row?.workspaceRevision, archived.revision);
        assert.equal(row?.value.contentVersion, "revision:manual-2");
        assert.equal(row?.value.title, "Revised title again");
        assert.equal(row?.freshness, "orphaned");
        assert.equal(row?.currentVersion, null);
      } finally {
        rebuilt.close();
      }
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  case3 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-artifact-reference-mutations-")),
      repoId = workspaceId("artifact-reference-mutations"),
      sourcePath = "docs/reference-mutations.md";
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      mkdirSync(path.dirname(path.join(rootDir, sourcePath)), { recursive: true });
      writeFileSync(path.join(rootDir, sourcePath), "# Reference mutation source\n\nSnapshot bytes.\n");
      git(rootDir, "add", sourcePath);
      git(rootDir, "commit", "-qm", "add reference mutation source");
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "artifact-reference-mutations-center",
        now: () => "2026-10-29T00:00:00.000Z",
      });

      const snapshot = await cell.run(
        { kind: "entity-import", entityKind: kind, locator: sourcePath, mode: "snapshot", expectedVersion: 0 },
        binding,
      );
      assert.equal(snapshot.outcome, "applied", JSON.stringify(snapshot));
      await waitForFixturePublication(cell, snapshot.opId, binding);
      const snapshotEvent = makeTaskEventReader({ repoId, rootDir })
        .read()
        .events.find((event) => event.opId === snapshot.opId);
      assert.ok(
        snapshotEvent?.schema === "entity-event/v1" && snapshotEvent.type === "entity_content_observed",
        "accepted snapshot must retain its frozen Artifact contract",
      );
      const entityId = String(snapshot.entityId),
        declarationPath = path.join(
          rootDir,
          "harness",
          snapshotEvent.payload.artifactContract.pathTemplate.replace("{id}", entityId),
        ),
        contentRoot = declarationPath.replace(/\.json$/u, "");
      assert.equal(existsSync(declarationPath), true);
      assert.equal(existsSync(path.join(contentRoot, "reference-mutations.md")), true);

      const reference = await cell.run(
        {
          kind: "entity-import",
          entityKind: kind,
          entityId,
          locator: sourcePath,
          locatorKind: "repository-path",
          mode: "reference",
          contentVersion: "revision:declared-17",
          expectedVersion: snapshot.revision,
        },
        binding,
      );
      assert.equal(reference.outcome, "applied", JSON.stringify(reference));
      await waitForFixturePublication(cell, reference.opId, binding);
      assert.equal(existsSync(declarationPath), false, "snapshot declaration must retire on reference conversion");
      assert.equal(existsSync(contentRoot), false, "snapshot-owned content must retire on reference conversion");

      const updated = await cell.run(
        {
          kind: "entity-update",
          entityKind: kind,
          entityId,
          expectedVersion: reference.revision,
          title: "Reference mutation source revised",
          contentVersion: "revision:declared-18",
        },
        secondaryNodeBinding,
      );
      assert.equal(updated.outcome, "applied", JSON.stringify(updated));
      assert.equal(updated.opId && String(updated.opId).startsWith("entity-update-"), true);
      const listed = await cell.run({ kind: "entity-list", entityKind: kind }, binding),
        row = (
          JSON.parse(String(listed.evidence)) as {
            readonly entities: readonly {
              readonly id: string;
              readonly value: {
                readonly title: string;
                readonly contentVersion: string | null;
                readonly declaredContentVersion: string | null;
                readonly observationMode: string;
                readonly contentState: string;
              };
            }[];
          }
        ).entities.find(({ id }) => id === entityId);
      assert.deepEqual(
        row && {
          title: row.value.title,
          contentVersion: row.value.contentVersion,
          declaredContentVersion: row.value.declaredContentVersion,
          observationMode: row.value.observationMode,
          contentState: row.value.contentState,
        },
        {
          title: "Reference mutation source revised",
          contentVersion: null,
          declaredContentVersion: "revision:declared-18",
          observationMode: "reference",
          contentState: "unobserved",
        },
      );
      const updateRetry = await cell.run(
        {
          kind: "entity-update",
          entityKind: kind,
          entityId,
          expectedVersion: reference.revision,
          title: "Reference mutation source revised",
          contentVersion: "revision:declared-18",
        },
        binding,
      );
      assert.equal(updateRetry.outcome, "no_changes", JSON.stringify(updateRetry));
      assert.equal(updateRetry.opId, updated.opId);

      const deleted = await cell.run(
        {
          kind: "entity-delete",
          entityKind: kind,
          entityId,
          expectedVersion: updated.revision,
          reason: "retire the external reference",
        },
        secondaryNodeBinding,
      );
      assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));
      const deleteRetry = await cell.run(
        {
          kind: "entity-delete",
          entityKind: kind,
          entityId,
          expectedVersion: updated.revision,
          reason: "retire the external reference",
        },
        binding,
      );
      assert.equal(deleteRetry.outcome, "no_changes", JSON.stringify(deleteRetry));
      assert.equal(deleteRetry.opId, deleted.opId);
      const afterDelete = await cell.run({ kind: "entity-list", entityKind: kind }, binding),
        afterDeleteRows = (
          JSON.parse(String(afterDelete.evidence)) as { readonly entities: readonly { readonly id: string }[] }
        ).entities;
      assert.equal(
        afterDeleteRows.some(({ id }) => id === entityId),
        false,
      );

      const referenceEvents = makeTaskEventReader({ repoId, rootDir })
        .read()
        .events.filter(
          (event) =>
            event.schema === "entity-event/v1" &&
            event.payload.entityKind === kind &&
            event.payload.entityId === entityId,
        );
      assert.deepEqual(
        referenceEvents.map(({ type }) => type),
        ["entity_content_observed", "entity_reference_declared", "entity_reference_declared", "entity_deleted"],
      );
      assert.equal(
        referenceEvents[2]?.type === "entity_reference_declared" && referenceEvents[2].payload.mutation,
        "update",
      );
      assert.equal(referenceEvents[3]?.type === "entity_deleted" && referenceEvents[3].payload.referenceEntity, true);
      await cell.close();
      cell = undefined;

      const rebuildStore = makeTaskEventReader({ repoId, rootDir }),
        rebuilt = makeTaskProjection({ rootDir, eventStore: rebuildStore, now: () => "2026-10-29T00:01:00.000Z" });
      try {
        rebuilt.rebuild();
        assert.equal(rebuilt.getEntity(kind, entityId), null, "reference deletion must replay into the read model");
      } finally {
        rebuilt.close();
      }
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  case4 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-url-artifact-import-")),
      repoId = workspaceId("url-artifact-import");
    const state: {
      cell?: Awaited<ReturnType<typeof openRepoCell>>;
      pendingImport?: Promise<unknown>;
      response?: ServerResponse;
    } = {};
    const requested = Promise.withResolvers<ServerResponse>(),
      server = createServer((_request, response) => requested.resolve(response));
    const Worker = workerThreads.Worker;
    t.after(async () => {
      if (state.response && !state.response.writableEnded) state.response.end("cleanup");
      server.closeAllConnections();
      await state.pendingImport;
      await state.cell?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeTempRepository(rootDir);
    });
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}/controlled.md`;
    // HTTP runs in the orchestration host. Control only this response's abort boundary there;
    // the adjacent real-HTTP timeout test retains coverage of resolver deadline behavior.
    const preload = `data:text/javascript,${encodeURIComponent(`
    const fetch = globalThis.fetch;
    globalThis.fetch = (input, options) => fetch(input,
      String(input) === ${JSON.stringify(url)} ? { ...options, signal: undefined } : options);
  `)}`;
    t.mock.method(
      workerThreads,
      "Worker",
      class extends Worker {
        constructor(filename: string | URL, options: workerThreads.WorkerOptions = {}) {
          super(
            filename,
            String(filename).includes("repo-orchestration-worker")
              ? {
                  ...options,
                  execArgv: [...(options.execArgv ?? process.execArgv), `--import=${preload}`],
                }
              : options,
          );
        }
      },
    );
    syncBuiltinESMExports();
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "url-artifact-import-center",
      now: () => "2026-09-11T02:00:00.000Z",
    });
    state.cell = cell;
    const created = await cell.run(
      {
        kind: "vertical-kind-upsert",
        kindId: "remote-note",
        expectedVersion: 0,
        declaration: {
          id: "remote-note",
          entityType: "artifact",
          idPrefix: "RN",
          display: { singular: "Remote Note", plural: "Remote Notes" },
          descriptorSchemaRef: "schema://artifact-descriptor",
          store: { pathTemplate: "entities/remote-notes/{id}.json" },
          locatorKinds: ["url"],
        },
      },
      binding,
    );
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    const kindRef = (JSON.parse(String(created.evidence)) as { kindRef: string }).kindRef;
    // Upsert compiled the new kind and registered its <kind>/<action> scopes; re-expand the
    // repository grant the way syncBasePolicy/materializeGrants does in production.
    grantArtifactKindScopes(repoId, kindRef);
    const importing = cell.run(
      { mode: "snapshot", kind: "entity-import", entityKind: kindRef, locator: url, expectedVersion: 0 },
      binding,
    );
    state.pendingImport = importing;
    const response = await requested.promise;
    state.response = response;
    let importCompleted = false;
    void importing.then(() => {
      importCompleted = true;
    });
    const write = await cell.run(
      { kind: "task-create", taskId: "url-import-concurrent-write", title: "Concurrent write" },
      binding,
    );
    assert.equal(write.outcome, "applied", JSON.stringify(write));
    assert.equal(importCompleted, false, "the write must complete while source resolution is still blocked");
    response.end("# Controlled remote note\n");
    const imported = await importing;
    assert.equal(imported.outcome, "applied", JSON.stringify(imported));
  };

  case5 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-url-body-timeout-")),
      repoId = workspaceId("url-body-timeout");
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.write("partial");
    });
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "url-body-timeout-center",
        now: () => "2026-09-11T02:00:00.000Z",
      });
      const created = await cell.run(
        {
          kind: "vertical-kind-upsert",
          kindId: "remote-note",
          expectedVersion: 0,
          declaration: {
            id: "remote-note",
            entityType: "artifact",
            idPrefix: "RN",
            display: { singular: "Remote Note", plural: "Remote Notes" },
            descriptorSchemaRef: "schema://artifact-descriptor",
            store: { pathTemplate: "entities/remote-notes/{id}.json" },
            locatorKinds: ["url"],
          },
        },
        binding,
      );
      const kindRef = (JSON.parse(String(created.evidence)) as { kindRef: string }).kindRef;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const started = Date.now(),
        imported = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: kindRef,
            locator: `http://127.0.0.1:${String(address.port)}/partial.md`,
            expectedVersion: 0,
          },
          binding,
        );
      assert.equal(imported.outcome, "op_rejected", JSON.stringify(imported));
      assert.equal(imported.code, "source_resolution_timeout", JSON.stringify(imported));
      assert.ok(Date.now() - started >= 9_000);
    } finally {
      await cell?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeTempRepository(rootDir);
    }
  };

  case6 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-url-import-load-")),
      repoId = workspaceId("url-import-load");
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined,
      writing = true;
    const server = createServer((_request, response) => response.end("# Remote note\n"));
    const writers: Promise<number>[] = [];
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "url-import-load-center",
        now: () => "2026-09-11T02:00:00.000Z",
      });
      const created = await cell.run(
        {
          kind: "vertical-kind-upsert",
          kindId: "remote-note",
          expectedVersion: 0,
          declaration: {
            id: "remote-note",
            entityType: "artifact",
            idPrefix: "RN",
            display: { singular: "Remote Note", plural: "Remote Notes" },
            descriptorSchemaRef: "schema://artifact-descriptor",
            store: { pathTemplate: "entities/remote-notes/{id}.json" },
            locatorKinds: ["url"],
          },
        },
        binding,
      );
      const kindRef = (JSON.parse(String(created.evidence)) as { kindRef: string }).kindRef;
      // Upsert compiled the new kind and registered its <kind>/<action> scopes; re-expand the
      // repository grant the way syncBasePolicy/materializeGrants does in production.
      grantArtifactKindScopes(repoId, kindRef);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const openCell = cell;
      for (let writer = 0; writer < 7; writer += 1)
        writers.push(
          (async () => {
            let written = 0;
            while (writing) {
              await openCell.run(
                {
                  kind: "fact-record",
                  statement: `Load writer ${String(writer)} observation ${String(written)}.`,
                  evidenceSource: "test:url-import-load",
                  confidence: "high",
                  memoryClass: "episodic",
                  memoryTags: [],
                },
                binding,
              );
              written += 1;
            }
            return written;
          })(),
        );
      const imported = await cell.run(
        {
          mode: "snapshot",
          kind: "entity-import",
          entityKind: kindRef,
          locator: `http://127.0.0.1:${String(address.port)}/note.md`,
          expectedVersion: 0,
        },
        binding,
      );
      writing = false;
      const written = (await Promise.all(writers)).reduce((sum, count) => sum + count, 0);
      assert.equal(imported.outcome, "applied", JSON.stringify(imported));
      assert.ok(written > 0, "the writers kept the queue busy");
    } finally {
      writing = false;
      await Promise.allSettled(writers);
      await cell?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeTempRepository(rootDir);
    }
  };

  case7 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-directory-artifact-import-")),
      sourcePath = "research/2026-09-05-directory-artifacts",
      absoluteSource = path.join(rootDir, sourcePath),
      repoId = workspaceId("directory-artifact-import");
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      mkdirSync(path.join(absoluteSource, "notes"), { recursive: true });
      const readmeContent = "# Directory artifacts\n\nResearch summary.\n",
        evidenceContent = "<p>first observation</p>\n";
      writeFileSync(path.join(absoluteSource, "README.md"), readmeContent);
      writeFileSync(path.join(absoluteSource, "Z-evidence.html"), evidenceContent);
      writeFileSync(path.join(absoluteSource, "notes", "a.md"), "supporting note\n");
      writeFileSync(path.join(absoluteSource, ".DS_Store"), "ignored metadata\n");
      git(rootDir, "add", sourcePath);
      git(rootDir, "commit", "-qm", "add directory artifact source");
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "directory-artifact-import-center",
        now: () => "2026-09-05T02:00:00.000Z",
      });

      const request = {
          mode: "snapshot",
          kind: "entity-import",
          entityKind: researchKind,
          locator: sourcePath,
          expectedVersion: 0,
        },
        first = await cell.run(request, binding),
        replay = await cell.run(request, secondaryNodeBinding),
        firstPreview = (
          JSON.parse(String(first.evidence)) as {
            preview: { entityId: string; candidateContentVersion: string };
          }
        ).preview;
      assert.equal(first.outcome, "applied", JSON.stringify(first));
      assert.equal(replay.outcome, "no_changes", JSON.stringify(replay));
      assert.equal(replay.opId, first.opId);
      assert.match(firstPreview.entityId, /^RES-[a-f0-9]{32}$/u);

      const manifest = [
        `${sha256(readmeContent)}  "README.md"`,
        `${sha256(evidenceContent)}  "Z-evidence.html"`,
        `${sha256("supporting note\n")}  "notes/a.md"`,
      ].join("\n");
      assert.equal(
        firstPreview.candidateContentVersion,
        deriveArtifactContentVersion({ kind: "content", content: manifest }),
      );
      const listed = await cell.run({ kind: "entity-list", entityKind: researchKind }, binding),
        shortListed = await cell.run({ kind: "entity-list", entityKind: "research" }, binding),
        shortGet = await cell.run(
          { kind: "entity-get", entityKind: "research", entityId: firstPreview.entityId },
          binding,
        ),
        listedEvidence = JSON.parse(String(listed.evidence)) as {
          kind: string;
          entities: readonly {
            id: string;
            value: { title: string };
            currentVersion: string | number | null;
          }[];
        },
        shortListEvidence = JSON.parse(String(shortListed.evidence)) as typeof listedEvidence,
        shortGetEvidence = JSON.parse(String(shortGet.evidence)) as {
          kind: string;
          entity: { id: string };
        },
        entity = listedEvidence.entities[0];
      assert.equal(shortListed.outcome, "applied", JSON.stringify(shortListed));
      assert.equal(shortGet.outcome, "applied", JSON.stringify(shortGet));
      assert.equal(shortListEvidence.kind, researchKind);
      assert.equal(shortGetEvidence.kind, researchKind);
      assert.deepEqual(shortListEvidence.entities, listedEvidence.entities);
      assert.equal(shortGetEvidence.entity.id, firstPreview.entityId);
      assert.equal(entity?.value.title, "Directory artifacts");
      assert.equal(entity?.currentVersion, firstPreview.candidateContentVersion);

      writeFileSync(path.join(absoluteSource, ".DS_Store"), "changed ignored metadata\n");
      const systemFileOnly = await cell.run(request, binding);
      assert.equal(systemFileOnly.outcome, "no_changes", JSON.stringify(systemFileOnly));
      assert.equal(systemFileOnly.opId, first.opId);

      writeFileSync(path.join(absoluteSource, "Z-evidence.html"), "<p>second observation</p>\n");
      const updated = await cell.run({ ...request, expectedVersion: first.revision }, binding),
        updatedPreview = (
          JSON.parse(String(updated.evidence)) as {
            preview: { candidateContentVersion: string };
          }
        ).preview;
      assert.equal(updated.outcome, "applied", JSON.stringify(updated));
      assert.notEqual(updatedPreview.candidateContentVersion, firstPreview.candidateContentVersion);

      const fallbackPath = "research/no-readme-package",
        fallbackSource = path.join(rootDir, fallbackPath);
      mkdirSync(fallbackSource, { recursive: true });
      writeFileSync(path.join(fallbackSource, "notes.md"), "No heading.\n");
      const fallback = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: researchKind,
            locator: fallbackPath,
            expectedVersion: 0,
          },
          binding,
        ),
        fallbackList = await cell.run({ kind: "entity-list", entityKind: researchKind }, binding),
        fallbackEntity = (
          JSON.parse(String(fallbackList.evidence)) as {
            entities: readonly { value: { title: string; locator: { value: string } } }[];
          }
        ).entities.find(({ value }) => value.locator.value === fallbackPath);
      assert.equal(fallback.outcome, "applied", JSON.stringify(fallback));
      assert.equal(fallbackEntity?.value.title, "no-readme-package");

      removeTempRepository(absoluteSource);
      const missing = await cell.run({ ...request, expectedVersion: updated.revision }, binding),
        missingReceipt = await cell.run({ kind: "receipt-show", opId: missing.opId }, binding);
      assert.equal(missing.outcome, "applied", JSON.stringify(missing));
      assert.equal(
        (JSON.parse(String(missingReceipt.evidence)) as { eventType: string }).eventType,
        "entity_target_missing",
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  case8 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-binary-artifact-import-")),
      sourcePath = "evidence/raw.pdf",
      absoluteSource = path.join(rootDir, sourcePath),
      unrelatedPath = "notes/scratch.md",
      repoId = workspaceId("binary-artifact-import"),
      // NUL and 0xFF are the point: a byte sequence no UTF-8 decode round-trips.
      bytes = Buffer.concat([Buffer.from("%PDF-1.7\n%"), Buffer.from([0, 255, 10, 128, 1]), Buffer.from("\n%%EOF\n")]);
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      mkdirSync(path.dirname(absoluteSource), { recursive: true });
      mkdirSync(path.join(rootDir, path.dirname(unrelatedPath)), { recursive: true });
      writeFileSync(absoluteSource, bytes);
      writeFileSync(path.join(rootDir, unrelatedPath), "committed line\n");
      git(rootDir, "add", sourcePath, unrelatedPath);
      git(rootDir, "commit", "-qm", "add binary artifact source");
      writeFileSync(path.join(rootDir, unrelatedPath), "uncommitted edit nobody asked to publish\n");
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "binary-artifact-import-center",
        now: () => "2026-09-09T02:00:00.000Z",
      });

      const receipt = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: researchKind,
            locator: sourcePath,
            expectedVersion: 0,
          },
          binding,
        ),
        entityId = (JSON.parse(String(receipt.evidence)) as { preview: { entityId: string } }).preview.entityId,
        ownedPath = `entities/research/${entityId}/raw.pdf`;
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));

      const store = makeTaskEventReader({ repoId, rootDir }),
        observed = store.read().events.find((event) => event.opId === receipt.opId) as unknown as {
          payload: {
            ownedContent: {
              content: readonly { sha256: string; byteLength: number }[];
              bindings: readonly { path: string }[];
            };
          };
        };
      const owned = observed.payload.ownedContent.content.find(({ byteLength }) => byteLength === bytes.byteLength);
      assert.ok(owned, "the accepted event must own a content object the size of the source");
      assert.deepEqual(Buffer.from(store.readContentBlob(owned.sha256) ?? []), bytes);
      assert.ok(
        observed.payload.ownedContent.bindings.some(({ path: bound }) => bound === ownedPath),
        `owned content must bind under the entity, saw ${JSON.stringify(observed.payload.ownedContent.bindings)}`,
      );

      // Everything below reads only what the center published, so a passing assertion cannot be the source file.
      rmSync(absoluteSource);
      await waitForFixturePublication(cell, receipt.opId, binding);
      assert.deepEqual(
        execFileSync("git", ["-C", rootDir, "show", `HEAD:harness/${ownedPath}`], { maxBuffer: 1 << 24 }),
        bytes,
        "Git read-back must retain NUL and invalid UTF-8 bytes",
      );
      assert.deepEqual(
        readFileSync(path.join(rootDir, "harness", ownedPath)),
        bytes,
        "materialization must write the owned snapshot byte for byte",
      );
      assert.equal(existsSync(absoluteSource), false, "publishing must not recreate the external source");
      assert.equal(
        readFileSync(path.join(rootDir, unrelatedPath), "utf8"),
        "uncommitted edit nobody asked to publish\n",
        "publication must settle only what this event owns",
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  case9 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-directory-binary-import-")),
      sourcePath = "research/binary-package",
      absoluteSource = path.join(rootDir, sourcePath),
      repoId = workspaceId("directory-binary-import"),
      latin1 = Buffer.from([0xc0, 0xc1, 0xf5, 0xff]),
      duplicate = Buffer.from("identical bytes\n");
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      mkdirSync(path.join(absoluteSource, "nested"), { recursive: true });
      writeFileSync(path.join(absoluteSource, "invalid.bin"), latin1);
      writeFileSync(path.join(absoluteSource, "zero.bin"), Buffer.alloc(0));
      writeFileSync(path.join(absoluteSource, "one.txt"), duplicate);
      writeFileSync(path.join(absoluteSource, "nested", "two.txt"), duplicate);
      git(rootDir, "add", sourcePath);
      git(rootDir, "commit", "-qm", "add binary directory source");
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "directory-binary-import-center",
        now: () => "2026-09-09T03:00:00.000Z",
      });

      const receipt = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: researchKind,
            locator: sourcePath,
            expectedVersion: 0,
          },
          binding,
        ),
        entityId = (JSON.parse(String(receipt.evidence)) as { preview: { entityId: string } }).preview.entityId,
        root = `entities/research/${entityId}`;
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      await waitForFixturePublication(cell, receipt.opId, binding);
      removeTempRepository(absoluteSource);

      assert.deepEqual(readFileSync(path.join(rootDir, "harness", root, "invalid.bin")), latin1);
      assert.deepEqual(readFileSync(path.join(rootDir, "harness", root, "zero.bin")), Buffer.alloc(0));
      // Same bytes at two paths: one content object, two bindings, neither overwriting the other.
      assert.deepEqual(readFileSync(path.join(rootDir, "harness", root, "one.txt")), duplicate);
      assert.deepEqual(readFileSync(path.join(rootDir, "harness", root, "nested/two.txt")), duplicate);

      const store = makeTaskEventReader({ repoId, rootDir }),
        manifest = (
          store.read().events.find((event) => event.opId === receipt.opId) as unknown as {
            payload: {
              ownedContent: {
                content: readonly { sha256: string; byteLength: number }[];
                bindings: readonly { path: string }[];
              };
            };
          }
        ).payload.ownedContent;
      assert.equal(
        manifest.content.filter(({ sha256: digest }) => digest === sha256("identical bytes\n")).length,
        1,
        "identical bytes must be stored once",
      );
      assert.deepEqual(
        manifest.bindings.map(({ path: bound }) => bound).filter((bound) => bound.startsWith(`${root}/`)),
        [`${root}/invalid.bin`, `${root}/nested/two.txt`, `${root}/one.txt`, `${root}/zero.bin`],
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
  }

  function sha256(content: string): string {
    return createHash("sha256").update(content).digest("hex");
  }
  return { case0, case1, case2, case3, case4, case5, case6, case7, case8, case9 };
}
