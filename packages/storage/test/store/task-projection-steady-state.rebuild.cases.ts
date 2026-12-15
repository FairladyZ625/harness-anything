// Consolidated test case bodies from packages/storage/test/store/task-projection-rebuild.integration.test.ts (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compileSettingsChangedEvent } from "@harness-anything/kernel/internal/domain/settings-event.ts";
import {
  emptyTaskLifecycleSnapshot,
  lifecycleDocumentPaths,
  reduceTaskEvent,
  slugifyTaskTitle,
} from "@harness-anything/kernel";
import { validateTaskEvent } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import {
  readSettingsFacet,
  repositorySettings,
  writeRepositorySettingsFacet,
} from "@harness-anything/kernel/internal/domain/settings.ts";
import { compileScheduleDefinitionEvent } from "@harness-anything/kernel/internal/domain/schedule-event.ts";
import { createScheduleV1 } from "@harness-anything/kernel/internal/domain/schedule.ts";
import { compileVerticalDeclarationEvent } from "@harness-anything/kernel/internal/domain/vertical-declaration.ts";
import { decodeVerticalDefinition } from "@harness-anything/kernel/internal/schemas/vertical-definition.ts";
import { normalizeHistoricalVerticalDocument } from "@harness-anything/kernel/internal/domain/historical-event-normalization.ts";
import { makeTaskProjection, makeTaskProjectionReader } from "../../src/projection/rebuildable-task-projection.ts";
import { withQueryOnlyDatabaseSession } from "../../src/projection/rebuildable-task-projection-database.ts";
import type { EventStreamPort } from "@harness-anything/kernel/internal/ports/task-projection-source.ts";
import {
  makeTaskEventStore,
  type CanonicalEventStore,
  type CanonicalWriteBundle,
} from "../../src/store/task-event-store.ts";
import { makeTaskEventReader } from "../../src/store/task-event-store-factory.ts";
import { openReplicaStore } from "../../src/store/replica-store.ts";
import { openSqliteEventStore, sqliteContentObjectPath, sqliteLedgerPath } from "../../src/store/sqlite-event-store.ts";
import { BASE_BACKUP_ARCHIVE_ROOT } from "../../src/fleet-basebackup-layout.ts";
import { hydrateReplicaSeed } from "../../src/fleet-replica-seed.ts";
import type { BaseBackupMetadata } from "../../src/fleet-basebackup.ts";
import { localGitObjectRefStore } from "../../src/store/local-version-control-system.ts";
import { freezeDeclaredWritePlan } from "@harness-anything/kernel/internal/domain/write-chain.contract.ts";
import {
  artifactImportOperationId,
  artifactObservationId,
  canonicalArtifactReferenceSourceIdentity,
} from "@harness-anything/kernel/internal/domain/artifact-entity.ts";
import { validateCurrentTaskEvent } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import type { TaskEventV1 } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import {
  serializeCanonicalEventUnchecked,
  type PersistedCanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  DOC_CODEC_ID,
  DOC_POLICY_ID,
  docSyncWritePlan,
  decideDocWrite,
  parseDocWriteIntent,
  serializeCanonicalEvent,
  type DocEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  MIGRATION_DOCUMENT_POLICY_ID,
  MIGRATION_IMPORT_SOURCE,
  migrationImportWritePlan,
  type MigrationImportEventV1,
} from "@harness-anything/kernel/internal/domain/migration-import-event.ts";
import { OPAQUE_TEXTUAL_POLICY_ID } from "@harness-anything/kernel/internal/domain/artifact-text-classification.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { taskProjectionSchemaVersion } from "../../src/projection/projection-schema.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { withTempStoreAsync } from "./helpers.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

type Wave15CaseFn = (t: TestContext) => void | Promise<void>;

export function createTaskProjectionRebuildCases() {
  let case0!: Wave15CaseFn;
  let case1!: Wave15CaseFn;
  let case2!: Wave15CaseFn;
  let case3!: Wave15CaseFn;
  let case4!: Wave15CaseFn;
  let case5!: Wave15CaseFn;
  let case6!: Wave15CaseFn;
  let case7!: Wave15CaseFn;
  let case8!: Wave15CaseFn;
  let case9!: Wave15CaseFn;
  let case10!: Wave15CaseFn;
  let case11!: Wave15CaseFn;
  let case12!: Wave15CaseFn;
  let case13!: Wave15CaseFn;
  let case14!: Wave15CaseFn;
  let case15!: Wave15CaseFn;
  let case16!: Wave15CaseFn;
  let case17!: Wave15CaseFn;
  let case18!: Wave15CaseFn;
  let case19!: Wave15CaseFn;
  let case20!: Wave15CaseFn;

  case0 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "retired-shapes-cold-rebuild", rootDir }),
        task = lifecycleFixture().events[0]!,
        retiredSettingsBody = readFileSync(
          new URL("../../../kernel/fixtures/settings-migration/retired-settings-before.yaml", import.meta.url),
          "utf8",
        ),
        retiredSettingsHash = sha256Text(retiredSettingsBody);
      eventStore.append({ event: task, plan: taskLifecycleWritePlan(task), blobs: [] });

      const schedule = createScheduleV1({
          scheduleId: "schedule-retired-ci-observe",
          name: "Retired CI Observe",
          mode: "detect",
          spec: {
            trigger: { kind: "interval", everyMs: 60_000, anchorAt: "2026-10-20T00:00:00.000Z" },
            target: { kind: "agent", agentId: "codex" },
            mission: "Exercise historical schedule replay.",
          },
          actor: { principal: { personId: "fixture" }, executor: null },
          occurredAt: "2026-10-20T00:00:00.000Z",
        }),
        scheduleBundle = compileScheduleDefinitionEvent({
          type: "schedule_created",
          schedule,
          eventId: "event-retired-schedule",
          opId: "retired-schedule",
          workspaceRevision: 2,
          actor: { principal: { personId: "fixture" }, executor: null },
          source: "local",
          occurredAt: "2026-10-20T00:00:00.000Z",
        });
      eventStore.append(scheduleBundle);

      mkdirSync(path.join(rootDir, "harness"), { recursive: true });
      writeFileSync(path.join(rootDir, "harness/harness.yaml"), retiredSettingsBody);
      const settings = repositorySettings(readSettingsFacet(retiredSettingsBody)),
        settingsBundle = compileSettingsChangedEvent({
          settings,
          baseDocumentBody: retiredSettingsBody,
          candidateDocumentBody: writeRepositorySettingsFacet(retiredSettingsBody, settings),
          eventId: "event-retired-settings",
          opId: "retired-settings",
          workspaceRevision: 3,
          actor: { principal: { personId: "fixture" }, executor: null },
          source: "local",
          occurredAt: "2026-10-20T00:00:00.000Z",
        });
      eventStore.append(settingsBundle);

      const verticalDefinition = decodeVerticalDefinition(
          JSON.parse(
            readFileSync(
              new URL("../../../kernel/fixtures/schemas/vertical-definition/valid.json", import.meta.url),
              "utf8",
            ),
          ),
        ),
        retiredVerticalDefinition = {
          ...verticalDefinition,
          completion: {
            ...verticalDefinition.completion,
            sources: {
              ci: { kind: "github-actions", predicateType: "ci/succeeded", resultSchema: {} },
            },
            gates: { ci: { source: "ci", appliesTo: "code" } },
          },
        },
        verticalBundle = compileVerticalDeclarationEvent({
          type: "vertical_declared",
          definition: retiredVerticalDefinition,
          eventId: "event-retired-vertical",
          opId: "retired-vertical",
          workspaceRevision: 4,
          actor: { principal: { personId: "fixture" }, executor: null },
          source: "local",
          occurredAt: "2026-10-20T00:00:00.000Z",
        });
      eventStore.append(verticalBundle);
      await eventStore.settlePendingMaterialization();

      const ledger = new DatabaseSync(sqliteLedgerPath(rootDir));
      const retiredEventBytes = new Map<number, string>();
      const rewrite = (revision: number, change: (event: Record<string, unknown>) => void) => {
        const row = ledger.prepare("SELECT event_json FROM event WHERE revision = ?").get(revision) as {
            readonly event_json: string;
          },
          event = JSON.parse(row.event_json) as Record<string, unknown>;
        change(event);
        const bytes = serializeCanonicalEventUnchecked(event as unknown as PersistedCanonicalEventV1);
        retiredEventBytes.set(revision, bytes);
        ledger
          .prepare("UPDATE event SET event_json = ?, digest = ? WHERE revision = ?")
          .run(bytes, `sha256:${sha256Text(bytes)}`, revision);
      };
      rewrite(1, (event) => {
        const payload = event.payload as { task: Record<string, unknown> };
        // One accepted write can carry both retired keys: the fact quota gate and the code/doc gate
        // were removed at different times, and neither may make a cold rebuild unreadable.
        payload.task.closeoutOverrides = { fact: false, codeDoc: true };
      });
      rewrite(2, (event) => {
        const payload = event.payload as { schedule: { status: Record<string, unknown> } };
        payload.schedule.status.ciObserve = { workflow: "rewrite-ci" };
      });
      rewrite(3, (event) => {
        const payload = event.payload as {
            settings: Record<string, unknown>;
            harnessDocumentClaim: Record<string, unknown>;
          },
          settingsValue = payload.settings;
        settingsValue.workerPermissions = {
          ...(settingsValue.workerPermissions as Record<string, unknown>),
          ciRead: true,
          artifactRead: true,
          pullRequest: true,
          merge: true,
          repositorySettings: true,
          gitlab: true,
        };
        settingsValue.delivery = { ...(settingsValue.delivery as Record<string, unknown>), platform: "github" };
        settingsValue.ci = { workflows: ["rewrite-ci"] };
        settingsValue.gates = [
          ...(settingsValue.gates as readonly Record<string, unknown>[]),
          {
            gateId: "ci",
            adapter: "github-actions",
            branch: "main",
            event: "push",
            coverage: "descendant",
            selection: "newest",
          },
        ];
        payload.harnessDocumentClaim.sha256 = retiredSettingsHash;
        payload.harnessDocumentClaim.size = Buffer.byteLength(retiredSettingsBody);
      });
      const objectRoot = path.join(path.dirname(sqliteLedgerPath(rootDir)), "objects", "sha256"),
        retiredSettingsObject = path.join(objectRoot, retiredSettingsHash.slice(0, 2), retiredSettingsHash.slice(2));
      mkdirSync(path.dirname(retiredSettingsObject), { recursive: true });
      writeFileSync(retiredSettingsObject, retiredSettingsBody);
      ledger.close();

      const projection = makeTaskProjection({
        rootDir,
        eventStore,
        projectionPath: path.join(rootDir, ".harness/cache/retired-cold.sqlite"),
      });
      assert.equal(projection.rebuild().watermark, 4);
      const taskSnapshot = projection.read(task.taskId).snapshot.task,
        scheduleEntity = projection.getEntity("schedule", schedule.scheduleId),
        settingsEntity = projection.getEntity("settings", "repository"),
        settingsDocument = projection.readDocument("harness.yaml").document,
        verticalDocument = projection.readDocument("vertical.json").document;
      assert.ok(taskSnapshot);
      assert.deepEqual(taskSnapshot.closeoutOverrides, undefined);
      assert.equal(JSON.stringify(taskSnapshot).includes('"fact"'), false);
      assert.equal(JSON.stringify(taskSnapshot).includes('"codeDoc"'), false);
      assert.ok(scheduleEntity);
      assert.equal(Object.hasOwn(scheduleEntity.value.status as object, "ciObserve"), false);
      assert.ok(settingsEntity);
      assert.equal(JSON.stringify(settingsEntity.value).includes("ciRead"), false);
      assert.ok(settingsDocument);
      assert.equal(
        repositorySettings(readSettingsFacet(settingsDocument.body)).delivery.targetBranch,
        "release/stable",
      );
      assert.ok(verticalDocument);
      const normalizedVertical = normalizeHistoricalVerticalDocument(JSON.parse(verticalDocument.body)) as {
        readonly definition: { readonly completion: { readonly sources: Readonly<Record<string, unknown>> } };
      };
      assert.deepEqual(normalizedVertical.definition.completion.sources, {});
      assert.equal(eventStore.readContentBlob(retiredSettingsHash)?.byteLength, Buffer.byteLength(retiredSettingsBody));
      assert.equal(
        eventStore.readContentBlob(verticalBundle.blobs[0].sha256)?.byteLength,
        verticalBundle.blobs[0].size,
      );
      assert.equal(eventStore.read().events[0]?.schema, "task-event/v1");
      projection.close();

      const replicaRoot = path.join(rootDir, "edge-replica");
      mkdirSync(replicaRoot, { recursive: true });
      initRepo(replicaRoot);
      const replicaRepoId = "retired-settings-edge-copy",
        replicaSeed = makeTaskEventStore({ repoId: replicaRepoId, rootDir: replicaRoot });
      await replicaSeed.drain();
      const replica = openReplicaStore({ databasePath: sqliteLedgerPath(replicaRoot), repoId: replicaRepoId }),
        replicaStart = replica.position(),
        copiedEvents = eventStore.read().events.slice(0, 3),
        copiedEventRows = copiedEvents.map((copiedEvent, index) => {
          const revision = index + 1,
            eventJson = retiredEventBytes.get(revision)!;
          return {
            revision,
            opId: copiedEvent.opId,
            eventJson,
            occurredAt: copiedEvent.occurredAt,
            recordedAt: "2026-10-20T00:00:01.000Z",
            digest: `sha256:${sha256Text(eventJson)}`,
          };
        });
      replica.apply(
        {
          position: { ...replicaStart, sequence: replicaStart.sequence + 1, revision: copiedEventRows.length },
          events: copiedEventRows,
          outcome: null,
          writer: null,
        },
        [
          ...scheduleBundle.blobs,
          {
            sha256: retiredSettingsHash,
            size: Buffer.byteLength(retiredSettingsBody),
            mediaType: "application/yaml",
            body: retiredSettingsBody,
          },
        ],
      );
      replica.close();
      const replicaReader = makeTaskEventReader({ rootDir: replicaRoot, repoId: replicaRepoId }),
        replicaProjection = makeTaskProjection({
          rootDir: replicaRoot,
          eventStore: replicaReader,
          projectionPath: path.join(replicaRoot, ".harness/cache/retired-settings-edge.sqlite"),
        });
      assert.equal(replicaProjection.rebuild().watermark, 3);
      assert.equal(
        JSON.stringify(replicaProjection.getEntity("settings", "repository")?.value).includes("ciRead"),
        false,
      );
      assert.equal(
        repositorySettings(readSettingsFacet(replicaProjection.readDocument("harness.yaml").document!.body)).delivery
          .targetBranch,
        "release/stable",
      );
      replicaProjection.close();
      await replicaReader.drain();
      await eventStore.drain();
    });
  };
  case1 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "retired-code-doc-rebuild", rootDir }),
        events = lifecycleFixture({ complete: false }).events,
        submitted = events
          .slice(0, 3)
          .reduce((state, event) => reduceTaskEvent(state, event), emptyTaskLifecycleSnapshot()),
        task = submitted.task!,
        execution = submitted.executions[0]!,
        packagePath = `tasks/${task.taskId}-${slugifyTaskTitle(task.title)}`,
        bodies = new Map([
          [`${packagePath}/INDEX.md`, "# Fixture\n"],
          [`${packagePath}/executions/${execution.executionId}.md`, "# Execution\n"],
          [`${packagePath}/code-doc-anchors.json`, '{"schema":"code-doc-anchors/v1"}\n'],
        ]),
        claims = [...bodies].map(([claimPath, body]) => ({
          path: claimPath,
          sha256: sha256Text(body),
          size: Buffer.byteLength(body),
          mediaType: claimPath.endsWith(".json") ? ("application/json" as const) : ("text/markdown" as const),
          policyId: "typed-machine-writer/v1" as const,
        }));
      for (const event of events.slice(0, 3))
        eventStore.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
      // Accepted history wrote the anchor claim and its witness; current admission rejects the type,
      // so this event can only enter the ledger through the raw historical carrier below.
      const retired = {
        schema: "task-event/v1",
        eventId: "event-retired-code-doc",
        workspaceRevision: 4,
        opId: "op-retired-code-doc",
        taskId: task.taskId,
        type: "code_doc_reconciled",
        actor: task.createdBy,
        source: "local",
        occurredAt: "2026-08-11T00:03:00.000Z",
        payload: {
          task,
          execution,
          documentClaims: claims,
          witness: {
            schema: "code-doc-witness/v1",
            witnessId: "code-doc-fixture",
            taskId: task.taskId,
            executionId: execution.executionId,
            commitSha: "a".repeat(40),
            iteration: 0,
            paths: ["README.md"],
            reconciledAt: "2026-08-11T00:03:00.000Z",
            actor: task.createdBy,
            source: "local",
          },
        },
      } as unknown as TaskEventV1;
      assert.deepEqual(validateTaskEvent(retired), [], "accepted history stays readable");
      assert.notDeepEqual(validateCurrentTaskEvent(retired), [], "no new write may admit the retired type");
      await eventStore.settlePendingMaterialization();
      // The ledger is the only carrier of an accepted retired envelope; write the row and the claimed
      // blobs exactly as the pre-retirement writer left them, without granting current admission.
      const ledger = new DatabaseSync(sqliteLedgerPath(rootDir)),
        retiredBytes = serializeCanonicalEventUnchecked(retired as unknown as PersistedCanonicalEventV1);
      try {
        ledger
          .prepare(
            "INSERT INTO event(revision, op_id, event_json, digest, occurred_at, recorded_at) VALUES(?,?,?,?,?,?)",
          )
          .run(
            4,
            retired.opId,
            retiredBytes,
            `sha256:${sha256Text(retiredBytes)}`,
            retired.occurredAt,
            retired.occurredAt,
          );
        ledger.prepare("UPDATE ledger_meta SET revision = 4 WHERE singleton = 1").run();
      } finally {
        ledger.close();
      }
      for (const [, body] of bodies) {
        const objectPath = sqliteContentObjectPath(rootDir, sha256Text(body)),
          objectDir = path.dirname(objectPath);
        mkdirSync(objectDir, { recursive: true });
        writeFileSync(objectPath, body);
      }

      const projection = makeTaskProjection({
        rootDir,
        eventStore,
        projectionPath: path.join(rootDir, ".harness/cache/retired-code-doc.sqlite"),
      });
      try {
        const rebuilt = projection.rebuild();
        assert.equal(rebuilt.watermark, 4);
        // The retired envelope claimed three paths; a lost anchor path makes this cold rebuild throw
        // `lifecycle document paths mismatch` before any projection row is readable.
        assert.deepEqual(
          lifecycleDocumentPaths(retired, packagePath),
          claims.map((claim) => claim.path),
        );
        for (const [claimPath, body] of bodies)
          assert.equal(projection.readDocument(claimPath).document?.body, body, claimPath);
        assert.deepEqual(reduceTaskEvent(submitted, retired), {
          ...submitted,
          revision: 4,
          task,
          executions: [execution],
        });
      } finally {
        projection.close();
        await eventStore.drain();
      }
    });
  };
  case2 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore }),
        body = "# Notes\n\nAppended prose.\n",
        hash = sha256Text(body),
        base = eventStore.currentCut();
      const event: DocEventV1 = {
        schema: "doc-event/v1",
        eventId: "doc-event",
        workspaceRevision: 1,
        opId: "doc-op",
        type: "documents_written",
        actor: { principal: { personId: "person-1" }, executor: null },
        source: "local",
        occurredAt: "2026-08-11T00:00:00.000Z",
        payload: {
          executionId: "execution-1",
          baseLedgerSha: base,
          changes: [
            {
              path: "context/notes.md",
              baseBlobSha256: null,
              candidate: { sha256: hash, size: Buffer.byteLength(body), mediaType: "text/markdown" },
              policyId: DOC_POLICY_ID,
              regionProofs: [
                {
                  regionId: "heading/notes",
                  policyId: DOC_POLICY_ID,
                  codecId: DOC_CODEC_ID,
                  baseSha256: sha256Text(""),
                  candidateSha256: hash,
                  insertBytes: Buffer.byteLength(body),
                },
              ],
            },
          ],
        },
      };
      const plan = docSyncWritePlan(event);
      eventStore.append({
        event,
        plan,
        blobs: [{ sha256: hash, size: Buffer.byteLength(body), mediaType: "text/markdown", body }],
      });
      assert.throws(() => projection.apply(event), /write plan/iu);
      for (const invalidPlan of [
        { ...plan, targets: plan.targets.filter((target) => target.kind !== "content_blob") },
        {
          ...plan,
          targets: [
            ...plan.targets,
            { kind: "content_blob" as const, sha256: "f".repeat(64), size: 1, mediaType: "text/plain" },
          ],
        },
        { ...plan, commandType: "TaskCreate" as const },
      ]) {
        const frozen = freezeDeclaredWritePlan(invalidPlan, [invalidPlan.commandType]);
        assert.throws(() => projection.apply(event, frozen), /write plan/iu);
      }
      assert.deepEqual(projection.apply(event, plan).metrics, { storeTransactions: 1, reducedItems: 1 });
      const first = projection.readDocument("context/notes.md");
      assert.equal(first.status, "ready");
      assert.equal(first.document?.body, body);
      assert.equal(first.document?.blobSha256, hash);
      const duplicate = {
        ...event,
        eventId: "duplicate-doc-event",
        opId: "duplicate-doc-op",
        workspaceRevision: 2,
        payload: { ...event.payload, baseLedgerSha: eventStore.currentCut() },
      } satisfies DocEventV1;
      eventStore.append({
        event: duplicate,
        plan: docSyncWritePlan(duplicate),
        blobs: [{ sha256: hash, size: Buffer.byteLength(body), mediaType: "text/markdown", body }],
      });
      projection.apply(duplicate, docSyncWritePlan(duplicate));
      assert.equal(projection.readDocument("context/notes.md").document?.body, body);
      assert.equal(projection.readOperation(event.opId)?.event.schema, "doc-event/v1");
      projection.close();
      rmSync(projection.path, { force: true });
      projection.rebuild();
      const reopened = projection.readDocument("context/notes.md");
      assert.equal(reopened.status, "ready");
      assert.deepEqual(reopened.document, first.document);
      projection.close();
      rmSync(projection.path, { force: true });
      const rebuilt = projection.rebuild();
      assert.equal(rebuilt.watermark, 2);
      assert.deepEqual(projection.readDocument("context/notes.md").document, first.document);
    });
  };

  case3 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "null-base-replay", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore }),
        documentPath = "context/replayed-report.md",
        firstBody = "# Replayed report\n\nEarlier accepted claim.\n",
        secondBody = "# Replayed report\n\nLater accepted create claim.\n";
      try {
        eventStore.append(replayDocumentBundle(eventStore, "replay-first", documentPath, firstBody, null));
        assert.equal(projection.catchUp().watermark, 1);
        assert.equal(projection.readDocument(documentPath).document?.body, firstBody);

        eventStore.append(replayDocumentBundle(eventStore, "replay-second", documentPath, secondBody, null));
        assert.equal(projection.rebuild().watermark, 2);
        const replayed = projection.readDocument(documentPath);
        assert.equal(replayed.status, "ready");
        assert.equal(replayed.document?.body, secondBody);
        assert.equal(replayed.sourceRevision, 2);
      } finally {
        projection.close();
      }
    });
  };

  case4 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "wrong-base-replay", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore }),
        documentPath = "context/replayed-report.md",
        firstBody = "# Replayed report\n\nEarlier accepted claim.\n",
        secondBody = "# Replayed report\n\nClaim with a stale base.\n";
      try {
        eventStore.append(replayDocumentBundle(eventStore, "replay-base-first", documentPath, firstBody, null));
        assert.equal(projection.catchUp().watermark, 1);
        eventStore.append(
          replayDocumentBundle(eventStore, "replay-base-second", documentPath, secondBody, sha256Text("stale base")),
        );
        assert.throws(() => projection.rebuild(), /document base mismatch for context\/replayed-report\.md/u);
      } finally {
        projection.close();
      }
    });
  };
  case5 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "projection-reader", rootDir }),
        writer = makeTaskProjection({ rootDir, eventStore }),
        template = lifecycleFixture().events[0]!;
      if (template.type !== "task_created") throw new Error("lifecycle fixture must begin with task_created");
      const second: TaskEventV1 = {
        ...template,
        eventId: "projection-reader-event-2",
        opId: "projection-reader-op-2",
        taskId: "projection-reader-task-2",
        workspaceRevision: 2,
        payload: {
          ...template.payload,
          task: { ...template.payload.task, taskId: "projection-reader-task-2", title: "Second task" },
        },
      };
      eventStore.append(taskBundle(template));
      writer.apply(template, taskLifecycleWritePlan(template));
      const reader = makeTaskProjectionReader({ rootDir });
      reader.withSession((queries) => {
        assert.equal("apply" in queries, false);
        assert.equal(queries.list().rows.length, 1);
        const nested = makeTaskProjectionReader({ rootDir });
        nested.withSession((inner) => assert.equal(inner.list().rows.length, 1));
        nested.close();
        assert.throws(
          () => withQueryOnlyDatabaseSession(`${writer.path}-other`, eventStore.readHead, () => undefined),
          /cannot open a different projection/u,
        );
        eventStore.append(taskBundle(second));
        writer.apply(second, taskLifecycleWritePlan(second));
        assert.equal(queries.list().rows.length, 1, "one request stays on its original SQLite snapshot");
      });
      assert.equal(
        reader.withSession((queries) => queries.list().rows.length),
        2,
      );
      reader.close();
      writer.close();
    });
  };
  case6 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "stale-retirement", rootDir }),
        documentPath = "tasks/task-1/facts.md",
        body = "# Legacy facts\n",
        hash = sha256Text(body),
        physicalBody = "# Facts changed outside the event stream\n",
        physicalPath = path.join(rootDir, "harness", documentPath),
        seed: DocEventV1 = {
          schema: "doc-event/v1",
          eventId: "retirement-seed",
          workspaceRevision: 1,
          opId: "retirement-seed-op",
          type: "documents_written",
          actor: { principal: { personId: "person-1" }, executor: null },
          source: "local",
          occurredAt: "2026-08-11T00:00:00.000Z",
          payload: {
            executionId: null,
            baseLedgerSha: eventStore.currentCut(),
            changes: [
              {
                path: documentPath,
                baseBlobSha256: null,
                candidate: { sha256: hash, size: Buffer.byteLength(body), mediaType: "text/markdown" },
                policyId: OPAQUE_TEXTUAL_POLICY_ID,
                regionProofs: [],
              },
            ],
          },
        };
      eventStore.append({
        event: seed,
        plan: docSyncWritePlan(seed),
        blobs: [{ sha256: hash, size: Buffer.byteLength(body), mediaType: "text/markdown", body }],
      });
      mkdirSync(path.dirname(physicalPath), { recursive: true });
      writeFileSync(physicalPath, physicalBody);
      git(rootDir, "add", "harness");
      git(rootDir, "commit", "--quiet", "-m", "physical facts update");
      git(rootDir, "update-ref", "refs/ha/canonical", "HEAD");
      const retirementStore = makeTaskEventStore({ repoId: "stale-retirement", rootDir }),
        retirement: DocEventV1 = {
          ...seed,
          eventId: "stale-retirement",
          workspaceRevision: 2,
          opId: "stale-retirement-op",
          payload: {
            executionId: null,
            baseLedgerSha: retirementStore.currentCut(),
            changes: [
              {
                path: documentPath,
                baseBlobSha256: sha256Text(physicalBody),
                candidate: null,
                policyId: OPAQUE_TEXTUAL_POLICY_ID,
                regionProofs: [],
              },
            ],
            retirementReason: "legacy records were migrated",
          },
        };
      assert.throws(
        () => retirementStore.append({ event: retirement, plan: docSyncWritePlan(retirement), blobs: [] }),
        {
          code: "revision_conflict",
        },
      );
      assert.equal(retirementStore.read().revision, 1);
      assert.equal(retirementStore.readEvent(retirement.opId), null);
      const projection = makeTaskProjection({ rootDir, eventStore: retirementStore });
      assert.equal(projection.rebuild().watermark, 1);
      projection.close();
    });
  };
  case7 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      const event = lifecycleFixture().events[0]!,
        headlessStore = () => ({
          readHead: () => null,
          readBatch: () => ({ sourceRevision: 0, events: [], cursor: null, done: true, accessedItems: 0 }),
          readContentBlob: () => null,
        });
      const live = makeTaskProjection({ rootDir, eventStore: headlessStore() });
      live.apply(event, taskLifecycleWritePlan(event));
      live.close();
      const retained = readFileSync(live.path);
      const rejectsAheadCache = (error: unknown): boolean => {
        assert.equal(error instanceof Error, true);
        assert.equal((error as Error & { code?: string }).code, "invalid_store");
        assert.match((error as Error).message, /event stream head is null.*revisions 1-1.*cache retained/iu);
        assert.deepEqual(
          {
            cacheWatermark: (error as { cacheWatermark?: number }).cacheWatermark,
            eventStreamHead: (error as { eventStreamHead?: number | null }).eventStreamHead,
            missingRange: (error as { missingRange?: unknown }).missingRange,
          },
          { cacheWatermark: 1, eventStreamHead: null, missingRange: { from: 1, to: 1 } },
        );
        return true;
      };
      assert.throws(() => live.read(event.taskId), rejectsAheadCache);
      assert.throws(() => live.rebuild(), rejectsAheadCache);
      assert.deepEqual(readFileSync(live.path), retained);
      live.close();

      assert.throws(() => makeTaskProjection({ rootDir, eventStore: headlessStore() }), rejectsAheadCache);
      assert.deepEqual(readFileSync(live.path), retained);
    });
  };
  case8 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      const aliasRoot = `${rootDir}-alias`;
      symlinkSync(rootDir, aliasRoot, process.platform === "win32" ? "junction" : "dir");
      const source = () => ({
        readHead: () => null,
        readBatch: () => ({ sourceRevision: 0, events: [], cursor: null, done: true, accessedItems: 0 }),
        readContentBlob: () => null,
      });
      try {
        const canonical = makeTaskProjection({ rootDir, eventStore: source() });
        const aliased = makeTaskProjection({ rootDir: aliasRoot, eventStore: source() });
        canonical.read("missing");
        aliased.read("missing");
        aliased.close();
        rmSync(canonical.path, { force: true });
      } finally {
        removeTempRepository(aliasRoot);
      }
    });
  };
  case9 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const writer = makeTaskEventStore({ repoId: "batch-prefetch", rootDir }),
        count = 128;
      for (let revision = 1; revision <= count; revision += 1) writer.append(batchDocumentBundle(writer, revision));
      const reader = makeTaskEventStore({ repoId: "batch-prefetch", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: reader, catchUpLimit: 64 }),
        before = localGitObjectRefStore.processCount();
      let read = projection.readDocument(batchDocumentPath(count));
      for (let round = 0; read.status === "pending" && round < 4; round += 1) {
        projection.catchUp?.();
        read = projection.readDocument(batchDocumentPath(count));
      }
      assert.equal(read.status, "ready");
      assert.equal(read.document?.body, batchDocumentBody(count));
      const processes = localGitObjectRefStore.processCount() - before;
      assert.equal(
        processes <= 7,
        true,
        `cold projection opened ${processes} Git processes for ${count} claimed blobs across two batches`,
      );
    });
  };
  case10 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const writer = makeTaskEventStore({ repoId: "revision-ordered-batch", rootDir });
      for (const event of lifecycleFixture().events) writer.append(taskBundle(event));
      const batch = writer.readBatch(null, 4096);
      assert.deepEqual(
        batch.events.map((event) => event.workspaceRevision),
        [1, 2, 3, 4, 5, 6],
      );
    });
  };
  case11 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const fixture = lifecycleFixture().events,
        first = fixture[0]!,
        second = { ...fixture[1]!, workspaceRevision: 3 },
        source = {
          readHead: () => ({
            revision: second.workspaceRevision,
            eventDigest: `sha256:${sha256Text(serializeCanonicalEvent(second))}`,
          }),
          readBatch: (_cursor: string | null, _maxItems: number) => ({
            sourceRevision: second.workspaceRevision,
            events: [first, second],
            cursor: "done",
            done: true,
            accessedItems: 2,
            prefetchContent: () => new Map<string, Uint8Array | null>(),
          }),
          readContentBlob: () => null,
        },
        projection = makeTaskProjection({ rootDir, eventStore: source });
      const rebuilt = projection.rebuild();
      assert.equal(rebuilt.watermark, 3);
      assert.equal(projection.read(first.taskId).status, "ready");
      projection.close();
    });
  };
  case12 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const writer = makeTaskEventStore({ repoId: "missing-prefetch", rootDir });
      writer.append(batchDocumentBundle(writer, 1));
      const source = makeTaskEventStore({ repoId: "missing-prefetch", rootDir }),
        broken = {
          ...source,
          readBatch: (cursor: string | null, maxItems: number) => {
            const batch = source.readBatch(cursor, maxItems);
            return { ...batch, prefetchContent: () => new Map<string, Uint8Array | null>() };
          },
        },
        projection = makeTaskProjection({ rootDir, eventStore: broken });
      assert.throws(() => projection.rebuild(), /blob .* unavailable|not reachable/u);
    });
  };
  case13 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "replacement-rebuild", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore });
      const first = lifecycleFixture().events[0]!;
      eventStore.append(taskBundle(first));
      projection.apply(first, taskLifecycleWritePlan(first));
      projection.close();
      const stale = new DatabaseSync(projection.path);
      stale.exec("CREATE TABLE stale_projection_ddl (value TEXT)");
      stale.close();
      const rebuilt = projection.rebuild();
      assert.equal(rebuilt.watermark, 1);
      assert.equal(rebuilt.metrics.maxBatchItems <= 4096, true);
      projection.close();
      const replacement = new DatabaseSync(projection.path, { readOnly: true });
      assert.equal(
        replacement.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stale_projection_ddl'").get(),
        undefined,
      );
      replacement.close();
    });
  };
  case14 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      const template = lifecycleFixture().events[0]!;
      if (template.type !== "task_created") throw new Error("lifecycle fixture must begin with task_created");
      const count = 5_000,
        events = Array.from({ length: count }, (_, index) => {
          const revision = index + 1,
            taskId = `catch-up-${revision}`;
          return {
            ...template,
            eventId: `catch-up-event-${revision}`,
            opId: `catch-up-op-${revision}`,
            taskId,
            workspaceRevision: revision,
            payload: { ...template.payload, task: { ...template.payload.task, taskId } },
          };
        }),
        eventStore: EventStreamPort = {
          readHead: () => ({ revision: count, eventDigest: `sha256:${"a".repeat(64)}` }),
          readBatch: (cursor, maxItems) => {
            const start = cursor === null ? 0 : events.findIndex((event) => event.opId === cursor) + 1,
              batch = events.slice(start, start + maxItems);
            return {
              sourceRevision: count,
              events: batch,
              cursor: batch.at(-1)?.opId ?? cursor,
              done: start + batch.length >= events.length,
              accessedItems: batch.length,
              prefetchContent: () => new Map(),
            };
          },
          readContentBlob: () => null,
        },
        projection = makeTaskProjection({ rootDir, eventStore });
      const receipt = projection.catchUp!();
      assert.equal(receipt.watermark, count);
      assert.deepEqual(receipt.metrics, { storeTransactions: 2, reducedItems: count, maxBatchItems: 4_096 });
      projection.close();
    });
  };
  case15 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const writer = makeTaskEventStore({ repoId: "deferred-prefetch", rootDir });
      writer.append(batchDocumentBundle(writer, 1, "resume-op-6"));
      writer.append(batchDocumentBundle(writer, 2, "resume-op-48"));

      const first = makeTaskProjection({
        rootDir,
        eventStore: makeTaskEventStore({ repoId: "deferred-prefetch", rootDir }),
        catchUpLimit: 1,
      });
      const before = first.readDocument(batchDocumentPath(1));
      assert.deepEqual(
        { status: before.status, watermark: before.watermark, sourceRevision: before.sourceRevision },
        { status: "pending", watermark: 0, sourceRevision: 2 },
      );
      first.catchUp?.();
      const resumed = first.readDocument(batchDocumentPath(2));
      assert.equal(resumed.status, "ready");
      assert.equal(resumed.document?.body, batchDocumentBody(2));
      first.close();
    });
  };
  case16 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore }),
        body = "# Replica\n",
        hash = sha256Text(body),
        base = eventStore.currentCut();
      const event: DocEventV1 = {
          schema: "doc-event/v1",
          eventId: "replica-event",
          workspaceRevision: 1,
          opId: "replica-op",
          type: "documents_written",
          actor: { principal: { personId: "person-1" }, executor: null },
          source: "local",
          occurredAt: "2026-08-14T00:00:00.000Z",
          payload: {
            executionId: null,
            baseLedgerSha: base,
            changes: [
              {
                path: "context/replica.md",
                baseBlobSha256: null,
                candidate: { sha256: hash, size: Buffer.byteLength(body), mediaType: "text/markdown" },
                policyId: DOC_POLICY_ID,
                regionProofs: [
                  {
                    regionId: "heading/replica",
                    policyId: DOC_POLICY_ID,
                    codecId: DOC_CODEC_ID,
                    baseSha256: sha256Text(""),
                    candidateSha256: hash,
                    insertBytes: Buffer.byteLength(body),
                  },
                ],
              },
            ],
          },
        },
        plan = docSyncWritePlan(event);
      eventStore.append({
        event,
        plan,
        blobs: [{ sha256: hash, size: Buffer.byteLength(body), mediaType: "text/markdown", body }],
      });
      assert.deepEqual(projection.readReplicaBasis(null), {
        watermark: 0,
        sourceRevision: 1,
        headEvent: null,
        events: [],
        documents: [],
      });
      projection.apply(event, plan);
      assert.deepEqual(projection.readReplicaBasis(null), {
        watermark: 1,
        sourceRevision: 1,
        headEvent: event,
        events: [],
        documents: [
          {
            path: "context/replica.md",
            blobSha256: hash,
            size: Buffer.byteLength(body),
            mediaType: "text/markdown",
            policyId: DOC_POLICY_ID,
          },
        ],
      });
      assert.deepEqual(projection.readReplicaBasis(0).events, [event]);
    });
  };
  case17 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir }),
        standard = "governance/standards/notes-standard.md",
        actor = { principal: { personId: "person-1" }, executor: null } as const;
      const legacy = "# Standard\n\nLegacy wording.\n",
        legacyHash = sha256Text(legacy);
      const migration: MigrationImportEventV1 = {
        schema: "migration-import-event/v1",
        eventId: "event-migration",
        workspaceRevision: 1,
        opId: "op-migration",
        type: "entity_migrated",
        actor,
        source: MIGRATION_IMPORT_SOURCE,
        occurredAt: "2026-08-11T00:00:00.000Z",
        payload: {
          migratedFrom: standard,
          generation: "v0",
          entity: {
            kind: "repo-document",
            nodeKind: "file",
            documentClaim: {
              path: standard,
              sha256: legacyHash,
              size: Buffer.byteLength(legacy),
              mediaType: "text/markdown",
              policyId: MIGRATION_DOCUMENT_POLICY_ID,
            },
            referencedContentClaims: [],
          },
        },
      };
      eventStore.append({
        event: migration,
        plan: migrationImportWritePlan(migration),
        blobs: [{ sha256: legacyHash, size: Buffer.byteLength(legacy), mediaType: "text/markdown", body: legacy }],
      });
      const projection = makeTaskProjection({ rootDir, eventStore });
      projection.catchUp?.();
      const imported = projection.readDocument(standard);
      assert.equal(imported.status, "ready");
      assert.equal(imported.document?.policyId, MIGRATION_DOCUMENT_POLICY_ID);

      const authored = `${legacy}Replacement wording.\n`,
        intent = parseDocWriteIntent(
          {
            schema: "doc-write-intent/v1",
            executionId: null,
            baseLedgerSha: eventStore.currentCut(),
            changes: [
              {
                path: standard,
                baseBlobSha256: imported.document?.blobSha256 ?? null,
                policyId: DOC_POLICY_ID,
                candidate: {
                  ref: `doc-sync-claims/${sha256Text(authored)}`,
                  sha256: sha256Text(authored),
                  size: Buffer.byteLength(authored),
                  mediaType: "text/markdown",
                },
              },
            ],
          },
          "test-repo",
        );
      const decision = decideDocWrite({
        intent,
        opId: "op-upgrade",
        eventId: "event-upgrade",
        workspaceRevision: 2,
        actor,
        source: "local",
        occurredAt: "2026-08-11T00:01:00.000Z",
        currentLedgerSha: eventStore.currentCut(),
        lease: null,
        authorizationDecision: null,
        documents: [imported.document],
        claims: [Buffer.from(authored)],
      });
      assert.equal(decision.accepted, true, JSON.stringify(decision));
      if (!decision.accepted) return;
      assert.deepEqual(decision.event.payload.changes[0]?.policyUpgrade, {
        from: MIGRATION_DOCUMENT_POLICY_ID,
        to: DOC_POLICY_ID,
      });
      eventStore.append({ event: decision.event, plan: decision.plan, blobs: decision.blobs });

      projection.catchUp?.();
      const warm = projection.readDocument(standard);
      assert.equal(warm.status, "ready");
      assert.equal(warm.document?.policyId, DOC_POLICY_ID);
      assert.equal(warm.document?.body, authored);
      projection.close();
      rmSync(projection.path, { force: true });
      const rebuilt = projection.rebuild();
      assert.equal(rebuilt.watermark, 2);
      assert.deepEqual(projection.readDocument(standard).document, warm.document);
    });
  };
  case18 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "migration-archive", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore }),
        migration: MigrationImportEventV1 = {
          schema: "migration-import-event/v1",
          eventId: "event-migration-archive",
          workspaceRevision: 1,
          opId: "op-migration-archive",
          type: "entity_migrated",
          actor: { principal: { personId: "person-1" }, executor: null },
          source: MIGRATION_IMPORT_SOURCE,
          occurredAt: "2026-08-11T00:00:00.000Z",
          payload: {
            migratedFrom: "execution/legacy:id",
            generation: "v0",
            entity: {
              kind: "archived-entity",
              entityKind: "execution",
              entityId: "legacy:id",
              disposition: "archived",
              reason: "truth_gap",
              provenance: "imported_snapshot",
              sourcePath: "tasks/task-1/executions/legacy:id.json",
              originalFields: { schema: "execution/legacy", opaque: true },
            },
          },
        };
      eventStore.append({ event: migration, plan: migrationImportWritePlan(migration), blobs: [] });
      projection.apply(migration, migrationImportWritePlan(migration));
      projection.close();
      projection.rebuild();
      projection.close();
      const db = new DatabaseSync(projection.path, { readOnly: true }),
        row = db
          .prepare("SELECT entity_id, workspace_revision, row_json FROM archived_entity WHERE entity_kind = ?")
          .get("execution") as { entity_id: string; workspace_revision: number; row_json: string };
      db.close();
      assert.equal(row.entity_id, "legacy:id");
      assert.equal(row.workspace_revision, 1);
      assert.deepEqual(JSON.parse(row.row_json), migration.payload.entity);
    });
  };

  case19 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-forward-replay-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    const repoId = "forward-replay-edge",
      seed = makeTaskEventStore({ repoId, rootDir });
    await seed.drain();

    const knownTaskEvent = structuredClone(lifecycleFixture().events[0]!) as TaskEventV1 & {
      payload: { task: Record<string, unknown> };
    };
    knownTaskEvent.payload.task.futureOptionalField = "center-added";

    const upsertBody = JSON.stringify({ schema: "future-entity/v1", title: "Future entity" }),
      upsertHash = sha256Text(upsertBody),
      upsertPath = "entities/future-kind/future-entity.json",
      unknownKindUpsert = {
        schema: "entity-event/v1",
        eventId: "future-kind-upsert-event",
        workspaceRevision: 2,
        opId: "future-kind-upsert-op",
        type: "entity_upserted",
        actor: { principal: { personId: "person-forward-replay" }, executor: null },
        source: "local",
        occurredAt: "2026-11-23T00:00:00.000Z",
        payload: {
          entityKind: "future-kind",
          entityId: "future-entity",
          declarationDocumentClaim: {
            path: upsertPath,
            sha256: upsertHash,
            size: Buffer.byteLength(upsertBody),
            mediaType: "application/json",
            policyId: "typed-entity/v1",
          },
          ownedContent: {
            schema: "entity-owned-content/v1",
            ownerRef: "future-kind/future-entity",
            schemaId: "schema://future-entity/v1",
            schemaVersion: 1,
            content: [{ sha256: upsertHash, byteLength: Buffer.byteLength(upsertBody), mediaType: "application/json" }],
            bindings: [{ path: upsertPath, contentSha256: upsertHash, policyId: "typed-entity/v1" }],
            directories: [],
            retirements: [],
            directoryRetirements: [],
          },
        },
      },
      artifactContract = {
        schema: "artifact-entity-contract/v1",
        typeIdentity: "future-artifact",
        kindVersion: 1,
        descriptorSchemaRef: "schema://artifact-descriptor",
        idPrefix: "FUT",
        pathTemplate: "entities/future-artifacts/{id}.json",
        locatorKinds: ["repository-path"],
      },
      entityId = "FUT-00000000000000000000000000000001",
      locator = { kind: "repository-path", value: "docs/future-artifact.md" } as const,
      sourceIdentity = canonicalArtifactReferenceSourceIdentity(locator, repoId),
      declaredContentVersion = "center-version-2",
      resolution = `reference:${declaredContentVersion}`,
      unknownDescriptorReference = {
        schema: "entity-event/v1",
        eventId: "future-descriptor-event",
        workspaceRevision: 3,
        opId: artifactImportOperationId({
          entityKind: artifactContract.typeIdentity,
          sourceIdentity,
          locator,
          resolution,
        }),
        type: "entity_reference_declared",
        actor: { principal: { personId: "person-forward-replay" }, executor: null },
        source: "local",
        occurredAt: "2026-11-23T00:00:01.000Z",
        payload: {
          entityKind: artifactContract.typeIdentity,
          entityId,
          locator,
          sourceIdentity,
          resolver: "reference",
          observationId: artifactObservationId({ entityId, locator, resolution }),
          artifactContract,
          declaredContentVersion,
          descriptor: {
            schema: artifactContract.descriptorSchemaRef,
            typeIdentity: artifactContract.typeIdentity,
            kindVersion: artifactContract.kindVersion,
            entityId,
            title: "Future artifact",
            locator,
            contentVersion: null,
            observationMode: "reference",
            contentState: "unobserved",
            declaredContentVersion,
            attributes: { centerAttribute: "retained" },
            source: sourceIdentity,
            futureDescriptorField: "center-added",
          },
          ownedContent: {
            schema: "entity-owned-content/v1",
            ownerRef: `${artifactContract.typeIdentity}/${entityId}`,
            schemaId: `${artifactContract.descriptorSchemaRef}#${artifactContract.typeIdentity}/v1`,
            schemaVersion: 1,
            content: [],
            bindings: [],
            directories: [],
            retirements: [],
            directoryRetirements: [],
          },
        },
      },
      schedule = createScheduleV1({
        scheduleId: "schedule-forward-replay",
        name: "Forward replay schedule",
        mode: "detect",
        spec: {
          trigger: { kind: "interval", everyMs: 60_000, anchorAt: "2026-11-23T00:00:00.000Z" },
          target: { kind: "agent", agentId: "codex" },
          mission: "Replay a schedule document with a future optional field.",
        },
        actor: { principal: { personId: "person-forward-replay" }, executor: null },
        occurredAt: "2026-11-23T00:00:01.000Z",
      }),
      scheduleBundle = compileScheduleDefinitionEvent({
        type: "schedule_created",
        schedule,
        eventId: "forward-schedule-event",
        opId: "forward-schedule-op",
        workspaceRevision: 4,
        actor: { principal: { personId: "person-forward-replay" }, executor: null },
        source: "local",
        occurredAt: "2026-11-23T00:00:01.000Z",
      }),
      scheduleBody = JSON.stringify({
        ...JSON.parse(scheduleBundle.blobs[0].body),
        futureOptionalField: "center-added",
      }),
      scheduleHash = sha256Text(scheduleBody),
      futureScheduleEvent = {
        ...scheduleBundle.event,
        payload: {
          ...scheduleBundle.event.payload,
          declarationDocumentClaim: {
            ...scheduleBundle.event.payload.declarationDocumentClaim,
            sha256: scheduleHash,
            size: Buffer.byteLength(scheduleBody),
          },
        },
      },
      unknownFactType = {
        schema: "fact-event/v1",
        eventId: "future-fact-type-event",
        workspaceRevision: 5,
        opId: "future-fact-type-op",
        factId: "F-12345678",
        type: "fact_recorded_with_future_evidence",
        actor: { principal: { personId: "person-forward-replay" }, executor: null },
        source: "local",
        occurredAt: "2026-11-23T00:00:02.000Z",
        payload: { futureEvidence: true },
      },
      unknownDecisionType = {
        schema: "decision-event/v1",
        eventId: "future-decision-type-event",
        workspaceRevision: 6,
        opId: "future-decision-type-op",
        decisionId: "dec_forward_compat",
        type: "decision_review_recorded_with_future_fields",
        actor: { principal: { personId: "person-forward-replay" }, executor: null },
        source: "local",
        occurredAt: "2026-11-23T00:00:03.000Z",
        payload: { futureReview: true },
      },
      unknownTaskType = {
        ...knownTaskEvent,
        eventId: "future-task-type-event",
        workspaceRevision: 7,
        opId: "future-task-type-op",
        type: "task_created_with_future_metadata",
        payload: { futureMetadata: true },
        occurredAt: "2026-11-23T00:00:04.000Z",
      },
      unknownSchema = {
        ...knownTaskEvent,
        schema: "task-event/v2",
        eventId: "future-schema-event",
        workspaceRevision: 8,
        opId: "future-schema-op",
        type: "task_created_with_future_schema",
        payload: { futureMetadata: true },
        occurredAt: "2026-11-23T00:00:05.000Z",
      },
      events = [
        knownTaskEvent,
        unknownKindUpsert,
        unknownDescriptorReference,
        futureScheduleEvent,
        unknownFactType,
        unknownDecisionType,
        unknownTaskType,
        unknownSchema,
      ],
      replica = openReplicaStore({ databasePath: sqliteLedgerPath(rootDir), repoId }),
      start = replica.position(),
      eventRows = events.map((event, index) => {
        const eventJson = serializeCanonicalEventUnchecked(event as never);
        return {
          revision: index + 1,
          opId: event.opId,
          eventJson,
          occurredAt: event.occurredAt,
          recordedAt: "2026-11-23T00:00:10.000Z",
          digest: `sha256:${sha256Text(eventJson)}`,
        };
      });
    replica.apply(
      {
        position: { ...start, sequence: start.sequence + 1, revision: eventRows.length },
        events: eventRows,
        outcome: null,
        writer: null,
      },
      [
        {
          sha256: upsertHash,
          size: Buffer.byteLength(upsertBody),
          mediaType: "application/json",
          body: upsertBody,
        },
        {
          sha256: scheduleHash,
          size: Buffer.byteLength(scheduleBody),
          mediaType: "application/json",
          body: scheduleBody,
        },
      ],
    );
    replica.close();

    const reader = makeTaskEventReader({ rootDir, repoId }),
      projectionPath = path.join(rootDir, ".harness/cache/forward-replay.sqlite");
    let projection = makeTaskProjection({ rootDir, eventStore: reader, projectionPath });
    const catchUp = await projection.catchUpAsync!();
    assert.equal(catchUp.watermark, eventRows.length);
    assert.equal(projection.read(knownTaskEvent.taskId).snapshot.task?.status, knownTaskEvent.payload.task.status);
    assert.equal(projection.getEntity("future-kind", "future-entity")?.freshness, "unknown");
    const futureArtifact = projection.getEntity("future-artifact", entityId);
    assert.equal(futureArtifact?.freshness, "unknown");
    assert.equal((futureArtifact?.value.attributes as Record<string, unknown>).centerAttribute, "retained");
    assert.equal(projection.getEntity("schedule", schedule.scheduleId)?.freshness, "current");

    const index = new DatabaseSync(projectionPath, { readOnly: true });
    try {
      const rows = index
        .prepare("SELECT op_id, event_schema, event_type FROM event_index ORDER BY workspace_revision")
        .all() as {
        readonly op_id: string;
        readonly event_schema: string | null;
        readonly event_type: string | null;
      }[];
      assert.equal(rows.length, eventRows.length);
      assert.deepEqual(
        rows.map((row) => row.op_id),
        events.map((event) => event.opId),
      );
      assert.deepEqual(
        rows.map((row) => row.event_schema),
        events.map((event) => event.schema),
      );
    } finally {
      index.close();
    }
    const hydratedFirst = projection.readOperation(events[0]!.opId);
    assert.equal(
      (hydratedFirst?.event as unknown as { payload: { task: { futureOptionalField: string } } }).payload.task
        .futureOptionalField,
      "center-added",
    );
    projection.close();

    const newer = new DatabaseSync(projectionPath);
    try {
      newer
        .prepare("UPDATE projection_meta SET schema_version = ? WHERE singleton = 1")
        .run(taskProjectionSchemaVersion + 1);
    } finally {
      newer.close();
    }
    projection = makeTaskProjection({ rootDir, eventStore: reader, projectionPath });
    const rebuilt = await projection.catchUpAsync!();
    assert.equal(rebuilt.watermark, eventRows.length);
    assert.equal(projection.read(knownTaskEvent.taskId).snapshot.task?.status, knownTaskEvent.payload.task.status);
    projection.close();
    await reader.drain();
  };

  case20 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const repoId = "forward-seed-edge",
        sourcePath = path.join(rootDir, "source-ledger.sqlite"),
        source = openSqliteEventStore({ repoId, databasePath: sourcePath, generation: 2 }),
        fence = { repoId, holder: "center", epoch: 1 },
        task = lifecycleFixture().events[0]!;
      source.claimWriter(fence);
      source.appendCommand({
        fence,
        intent: { opId: task.opId, intentDigest: `sha256:${sha256Text("forward seed")}`, summary: task.type },
        events: [task],
      });
      const position = source.replicationPosition(),
        outcome = source.outcomes()[0]!,
        row = source.eventRows()[0]!,
        futureEvent = { ...task, schema: "task-event/v2" },
        futureBytes = serializeCanonicalEventUnchecked(futureEvent as never),
        ledgerPath = path.join(rootDir, BASE_BACKUP_ARCHIVE_ROOT, "store", "generations", "3", "ledger.sqlite"),
        seedDirectory = path.dirname(ledgerPath);
      source.close();
      mkdirSync(seedDirectory, { recursive: true });
      const target = openSqliteEventStore({ repoId, databasePath: ledgerPath, generation: 3 });
      target.close();
      writeFileSync(
        path.join(seedDirectory, "canonical-seed.json"),
        JSON.stringify({
          events: [{ ...row, eventJson: futureBytes, digest: `sha256:${sha256Text(futureBytes)}` }],
          outcomes: [outcome],
          writer: fence,
        }),
      );
      const metadata: BaseBackupMetadata = {
        schema: "fleet-basebackup/v3",
        readerProfile: null,
        repoId,
        position,
        ledgerGeneration: 3,
        projectionSchema: taskProjectionSchemaVersion + 1,
      };

      await hydrateReplicaSeed(rootDir, metadata);

      const ledger = new DatabaseSync(ledgerPath, { readOnly: true }),
        projectionPath = path.join(rootDir, BASE_BACKUP_ARCHIVE_ROOT, "cache", "task.sqlite"),
        projection = new DatabaseSync(projectionPath, { readOnly: true });
      try {
        assert.equal(
          (ledger.prepare("SELECT event_json FROM event WHERE revision = 1").get() as { event_json: string })
            .event_json,
          futureBytes,
        );
        const indexedFuture = projection
          .prepare("SELECT op_id, event_schema, event_type FROM event_index WHERE workspace_revision = 1")
          .get() as {
          readonly op_id: string;
          readonly event_schema: string | null;
          readonly event_type: string | null;
        };
        assert.equal(indexedFuture.op_id, futureEvent.opId);
        assert.equal(indexedFuture.event_schema, "task-event/v2");
        assert.equal(indexedFuture.event_type, futureEvent.type);
        const summary = JSON.parse(
          (
            projection.prepare("SELECT summary_json FROM event_summary WHERE workspace_revision = 1").get() as {
              summary_json: string;
            }
          ).summary_json,
        ) as { readonly schema: string };
        assert.equal(summary.schema, "task-event/v2");
      } finally {
        projection.close();
        ledger.close();
      }
    });
  };

  function taskBundle(event: TaskEventV1): CanonicalWriteBundle {
    return { event, plan: taskLifecycleWritePlan(event), blobs: [] };
  }
  function batchDocumentBundle(
    store: CanonicalEventStore,
    revision: number,
    opId = `batch-op-${String(revision).padStart(4, "0")}`,
  ): CanonicalWriteBundle {
    const body = batchDocumentBody(revision),
      sha256 = sha256Text(body),
      path = batchDocumentPath(revision);
    const event: DocEventV1 = {
      schema: "doc-event/v1",
      eventId: `batch-event-${revision}`,
      workspaceRevision: revision,
      opId,
      type: "documents_written",
      actor: { principal: { personId: "person-1" }, executor: null },
      source: "local",
      occurredAt: "2026-08-19T00:00:00.000Z",
      payload: {
        executionId: null,
        baseLedgerSha: store.currentCut(),
        changes: [
          {
            path,
            baseBlobSha256: null,
            candidate: { sha256, size: Buffer.byteLength(body), mediaType: "text/markdown" },
            policyId: DOC_POLICY_ID,
            regionProofs: [
              {
                regionId: `heading/batch ${revision}`,
                policyId: DOC_POLICY_ID,
                codecId: DOC_CODEC_ID,
                baseSha256: sha256Text(""),
                candidateSha256: sha256,
                insertBytes: Buffer.byteLength(body),
              },
            ],
          },
        ],
      },
    };
    return {
      event,
      plan: docSyncWritePlan(event),
      blobs: [{ sha256, size: Buffer.byteLength(body), mediaType: "text/markdown", body }],
    };
  }
  function replayDocumentBundle(
    store: CanonicalEventStore,
    opId: string,
    documentPath: string,
    body: string,
    baseBlobSha256: string | null,
  ): CanonicalWriteBundle {
    const hash = sha256Text(body),
      event: DocEventV1 = {
        schema: "doc-event/v1",
        eventId: `${opId}-event`,
        workspaceRevision: store.read().revision + 1,
        opId,
        type: "documents_written",
        actor: { principal: { personId: "person-1" }, executor: null },
        source: "local",
        occurredAt: "2026-10-27T00:00:00.000Z",
        payload: {
          executionId: null,
          baseLedgerSha: store.currentCut(),
          changes: [
            {
              path: documentPath,
              baseBlobSha256,
              candidate: { sha256: hash, size: Buffer.byteLength(body), mediaType: "text/markdown" },
              policyId: DOC_POLICY_ID,
              regionProofs: [
                {
                  regionId: "heading/replayed-report",
                  policyId: DOC_POLICY_ID,
                  codecId: DOC_CODEC_ID,
                  baseSha256: baseBlobSha256 ?? sha256Text(""),
                  candidateSha256: hash,
                  insertBytes: Buffer.byteLength(body),
                },
              ],
            },
          ],
        },
      };
    return {
      event,
      plan: docSyncWritePlan(event),
      blobs: [{ sha256: hash, size: Buffer.byteLength(body), mediaType: "text/markdown", body }],
    };
  }
  function batchDocumentPath(revision: number): string {
    return `context/batch-${String(revision).padStart(4, "0")}.md`;
  }
  function batchDocumentBody(revision: number): string {
    return `# Batch ${revision}\n`;
  }
  function initRepo(rootDir: string): void {
    git(rootDir, "init", "--quiet");
    git(rootDir, "config", "user.name", "Projection Test");
    git(rootDir, "config", "user.email", "projection-test@example.invalid");
    git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "fixture base");
  }
  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  }

  return {
    case0,
    case1,
    case2,
    case3,
    case4,
    case5,
    case6,
    case7,
    case8,
    case9,
    case10,
    case11,
    case12,
    case13,
    case14,
    case15,
    case16,
    case17,
    case18,
    case19,
    case20,
  };
}
