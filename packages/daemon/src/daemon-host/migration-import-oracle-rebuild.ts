import { createFactEvent } from "@harness-anything/kernel";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { markdownH1 } from "./migration-import-tasks.ts";
import { createHostScratchDirectory } from "./host-environment-io.ts";
import path from "node:path";
import {
  makeTaskProjection,
  legacyRelationManualReason,
  normalizeLegacyRelationMigrationEvent,
  readLegacyMigrationSource,
  readMarkdownSource,
  taskEntryToRow,
  eventShapeMigrations,
} from "@harness-anything/storage";
import {
  REPLAY_TASK_GRAPH,
  canonicalMigrationProvenance,
  compileFactWrite,
  consumeKnownError,
  isMigrationImportEvent,
  normalizePersistedCanonicalEvent,
  parseCanonicalEvent,
  readScalar,
  resolveHarnessLayout,
  serializePersistedCanonicalEvent,
  sha256Text,
  stableStringify,
  type CanonicalWriteBundle,
  type MigrationImportEventV1,
  type PersistedCanonicalEventV1,
} from "@harness-anything/kernel";
import { readMigrationProjectionOracleAtPath, type MigrationProjectionOracle } from "@harness-anything/storage";
import { isMigrationImportRecord, migrationImportError } from "@harness-anything/storage";
import { timestamp } from "./migration-import-report.ts";
import { restateTaskContract } from "./migration-import-task-restatement.ts";
import { readAuthoredDocumentBytes } from "./authored-document-read-port.ts";
import type { MigrationFormatObservation } from "./migration-import-types.ts";

export interface MigrationEventInspection {
  readonly events: readonly PersistedCanonicalEventV1[];
  readonly eventHeadRevision: number | null;
  readonly observations: readonly MigrationFormatObservation[];
  readonly syntheticBlobs: ReadonlyMap<string, Uint8Array>;
  readonly normalizedRelationMigrationEntities: ReadonlyMap<string, MigrationImportEventV1["payload"]["entity"]>;
}

const migrationOracleActor = {
  principal: { personId: "migration-oracle" },
  executor: { kind: "agent", id: "migration-import" },
} as const;

/** Rebuilds only a disposable migration oracle. The source repository and its Git refs remain untouched. */
export function rebuildMigrationProjectionOracle(
  sourceRoot: string,
  inspection = inspectMigrationSourceEvents(sourceRoot),
): MigrationProjectionOracle {
  try {
    const rebuilt =
        inspection.events.length === 0
          ? emptyOracle(sourceRoot, inspection)
          : rebuildEventOracle(sourceRoot, inspection),
      oracle = {
        ...overlayAuthoredOracle(sourceRoot, rebuilt, inspection),
        normalizedRelationMigrationEntities: inspection.normalizedRelationMigrationEntities,
      };
    if (inspection.eventHeadRevision !== null && oracle.watermark !== inspection.eventHeadRevision)
      throw migrationImportError(
        "migration_projection_oracle_cut_mismatch",
        `Rebuilt projection watermark ${oracle.watermark} ` +
          `does not match canonical event head ${inspection.eventHeadRevision}.`,
      );
    return oracle;
  } catch (error) {
    if (migrationErrorCode(error) !== null) throw error;
    consumeKnownError(error);
    throw migrationImportError(
      "migration_projection_rebuild_failed",
      `Could not rebuild the source oracle without modifying the source: ` +
        `${error instanceof Error ? error.message : String(error)}.`,
    );
  }
}

export function inspectMigrationSourceEvents(sourceRoot: string): MigrationEventInspection {
  const layout = resolveHarnessLayout(sourceRoot),
    eventsRoot = path.join(layout.authoredRoot, "events"),
    observations: MigrationFormatObservation[] = [],
    syntheticBlobs = new Map<string, Uint8Array>(),
    events: PersistedCanonicalEventV1[] = [],
    normalizedRelationMigrationEntities = new Map<string, MigrationImportEventV1["payload"]["entity"]>(),
    ambiguousNormalizedRelations = new Set<string>(),
    normalizedRelationAliases = new Set<string>(),
    legacyRelationIds = new Map<string, string>(),
    legacyFactRefs = new Map<string, string>();
  for (const file of jsonFiles(eventsRoot).filter((candidate) => path.basename(candidate) !== "head.json")) {
    const sourcePath = portable(path.relative(sourceRoot, file));
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    } catch (error) {
      consumeKnownError(error);
      throw migrationImportError("invalid_migration_source", `${sourcePath}: canonical event is not JSON.`);
    }
    const legacyTask = containsSchema(raw, "task/v1"),
      legacyMigrationTaskWithoutProvenance = isLegacyMigrationTaskWithoutProvenance(raw);
    let event: PersistedCanonicalEventV1;
    try {
      event = normalizePersistedCanonicalEvent(parseCanonicalEvent(`${stableStringify(raw)}\n`));
    } catch (error) {
      const normalized = normalizeKnownLegacyEvent(raw, syntheticBlobs);
      if (normalized === null) {
        consumeKnownError(error);
        throw migrationImportError(
          "unsupported_legacy_event",
          `${sourcePath}: ${error instanceof Error ? error.message : String(error)}. ` +
            `Preserve the source and report this event schema before retrying.`,
        );
      }
      event = normalized;
      observations.push({
        code: "legacy_event_normalized",
        sourcePath,
        detail: legacyMigrationTaskWithoutProvenance
          ? "restated legacy migration task entity with provenance=imported_snapshot for oracle replay"
          : `normalized ${event.schema} to the current read contract for oracle replay`,
        treatment: "mechanically_normalized",
      });
    }
    if (legacyTask)
      observations.push({
        code: "legacy_event_normalized",
        sourcePath,
        detail: "restated embedded Task/v1 as Task/v2 with pinned=false and packageDisposition=active defaults",
        treatment: "mechanically_normalized",
      });
    event = normalizeScheduleFacet(sourceRoot, event, sourcePath, observations, syntheticBlobs);
    if (isMigrationImportEvent(event) && event.payload.entity.kind === "relation") {
      const migratedFrom = event.payload.migratedFrom,
        originalEntity = event.payload.entity;
      const legacyRelationId = event.payload.entity.relation.relation_id;
      for (const endpoint of [event.payload.entity.relation.source, event.payload.entity.relation.target]) {
        const match = /^fact\/[^/]+\/(F-[0-9A-HJKMNP-TV-Z]{8})$/u.exec(endpoint);
        if (match) legacyFactRefs.set(endpoint, `fact/${match[1]}`);
      }
      event = normalizeLegacyRelationMigrationEvent(event, legacyFactRefs, legacyRelationIds);
      const entity = event.payload.entity;
      if (entity.kind !== "relation") throw new Error("Legacy relation normalization changed entity kind");
      if (stableStringify(originalEntity) !== stableStringify(entity))
        for (const key of new Set([migratedFrom, legacyRelationId])) {
          const held = normalizedRelationMigrationEntities.get(key);
          if (ambiguousNormalizedRelations.has(key)) continue;
          if (held !== undefined && stableStringify(held) !== stableStringify(entity)) {
            normalizedRelationMigrationEntities.delete(key);
            ambiguousNormalizedRelations.add(key);
          } else normalizedRelationMigrationEntities.set(key, entity);
        }
      if (legacyRelationId !== entity.relation.relation_id) normalizedRelationAliases.add(event.opId);
      if (legacyRelationManualReason(entity.relation) !== null) continue;
    }
    events.push(event);
  }
  const canonicalRelationIds = new Set(
      events.flatMap((event) =>
        isMigrationImportEvent(event) &&
        event.payload.entity.kind === "relation" &&
        !normalizedRelationAliases.has(event.opId)
          ? [event.payload.entity.relation.relation_id]
          : [],
      ),
    ),
    replayEvents = events
      .filter(
        (event) =>
          !(
            normalizedRelationAliases.has(event.opId) &&
            isMigrationImportEvent(event) &&
            event.payload.entity.kind === "relation" &&
            canonicalRelationIds.has(event.payload.entity.relation.relation_id)
          ),
      )
      .sort((left, right) => left.workspaceRevision - right.workspaceRevision || left.opId.localeCompare(right.opId));
  const eventHeadRevision = readHeadRevision(eventsRoot) ?? replayEvents.at(-1)?.workspaceRevision ?? null;
  if (eventHeadRevision !== null && replayEvents.some((event) => event.workspaceRevision > eventHeadRevision))
    throw migrationImportError(
      "migration_projection_oracle_cut_mismatch",
      `Canonical event revision exceeds source head ${eventHeadRevision}.`,
    );
  return {
    events: replayEvents,
    eventHeadRevision,
    observations,
    syntheticBlobs,
    normalizedRelationMigrationEntities,
  };
}

function rebuildEventOracle(sourceRoot: string, inspection: MigrationEventInspection): MigrationProjectionOracle {
  const sourceRevision = inspection.eventHeadRevision ?? inspection.events.at(-1)?.workspaceRevision ?? 0,
    readSourceBlob = sourceBlobReader(sourceRoot, inspection.syntheticBlobs),
    eventDigest = inspection.events.length
      ? (`sha256:${sha256Text(serializePersistedCanonicalEvent(inspection.events.at(-1)!))}` as const)
      : null;
  let projection: ReturnType<typeof makeTaskProjection> | undefined;
  const upcastRelationShape = (event: PersistedCanonicalEventV1): PersistedCanonicalEventV1 =>
    event.schema !== "relation-event/v1" && event.schema !== "migration-import-event/v1"
      ? event
      : (eventShapeMigrations["relation-events-migrate"].rewrite(event, projection!)?.event ?? event);
  const scratch = createHostScratchDirectory("migrationOracle"),
    databasePath = path.join(scratch.directory, "task.sqlite");
  try {
    const eventStore = {
      readHead: () => (sourceRevision === 0 || eventDigest === null ? null : { revision: sourceRevision, eventDigest }),
      readBatch: (cursor: string | null, maxItems: number) => {
        const start = cursor === null ? 0 : Number(cursor),
          batch = inspection.events.slice(start, start + maxItems).map(upcastRelationShape),
          next = start + batch.length,
          done = next >= inspection.events.length;
        return {
          sourceRevision,
          events: batch,
          cursor: done ? null : String(next),
          done,
          accessedItems: batch.length,
          prefetchContent: (requested: readonly PersistedCanonicalEventV1[]) => {
            const hashes = new Set(requested.flatMap(contentHashes));
            return new Map([...hashes].map((hash) => [hash, readSourceBlob(hash)]));
          },
        };
      },
      readContentBlob: readSourceBlob,
    };
    projection = makeTaskProjection({ rootDir: scratch.directory, projectionPath: databasePath, eventStore });
    projection.rebuild();
    projection.close();
    projection = undefined;
    return readMigrationProjectionOracleAtPath(sourceRoot, databasePath, "rebuilt-source", [
      ...inspection.observations,
      {
        code: "source_projection_rebuilt",
        sourcePath: sourceProjectionPath(sourceRoot),
        detail: `rebuilt a disposable oracle from ${inspection.events.length} committed canonical events`,
        treatment: "rebuilt_read_only",
      },
    ]);
  } catch (error) {
    consumeKnownError(error);
    throw migrationImportError(
      "migration_projection_rebuild_failed",
      `Could not rebuild the source oracle without modifying the source: ` +
        `${error instanceof Error ? error.message : String(error)}.`,
    );
  } finally {
    try {
      projection?.close();
    } finally {
      scratch.close();
    }
  }
}

function overlayAuthoredOracle(
  sourceRoot: string,
  base: MigrationProjectionOracle,
  inspection: MigrationEventInspection,
): MigrationProjectionOracle {
  const layout = resolveHarnessLayout(sourceRoot),
    taskRead = readMarkdownSource(sourceRoot),
    cold = readLegacyMigrationSource(sourceRoot),
    tasks = new Map(base.tasks),
    decisions = new Map(base.decisions),
    facts = new Map(base.facts),
    relations = new Map(base.relations),
    executions = new Map(base.executions),
    entityKeys = new Set(base.entityKeys),
    firstTaskEvents = earliestTaskEvents(inspection.events);
  for (const entry of taskRead.entries) {
    const row = taskEntryToRow(layout, entry),
      occurredAt =
        timestamp(readScalar(entry.frontmatter, "  bindingCreatedAt")) ??
        timestamp(readScalar(entry.frontmatter, "bindingCreatedAt")) ??
        timestamp(readScalar(entry.frontmatter, "createdAt")),
      firstEvent =
        firstTaskEvents.get(row.taskId) ??
        (occurredAt ? { eventId: `authored:${row.taskId}`, occurredAt, workspaceRevision: 0 } : null),
      title = cleanScalar(readScalar(entry.frontmatter, "title")) || markdownH1(entry.body) || row.taskId,
      packagePath = portable(path.relative(layout.authoredRoot, path.dirname(entry.indexPath))),
      contract = restateTaskContract({
        sourceRoot,
        sourcePackageRoot: path.dirname(entry.indexPath),
        targetTaskId: row.taskId,
        targetPackagePath: packagePath,
        fallback: {
          title,
          taskClass: "standard",
          verticalId: row.vertical,
          presetId: row.preset,
          profileId: row.profile,
        },
      }),
      task = {
        schema: "task/v2",
        taskId: row.taskId,
        title,
        taskClass: "standard",
        status: row.canonicalStatus,
        graph: REPLAY_TASK_GRAPH,
        currentNode: row.canonicalStatus === "in_review" ? "review" : "implementation",
        iteration: 0,
        pinned: false,
        packageDisposition: row.packageDisposition,
        createdBy: migrationOracleActor,
        completionGateIds: [],
        presetSnapshotDigest: contract?.presetSnapshotDigest ?? null,
        ...(contract === null ? {} : { contractVersion: 1 as const }),
      };
    if (!tasks.has(row.taskId))
      tasks.set(row.taskId, {
        taskId: row.taskId,
        workspaceRevision: firstEvent?.workspaceRevision ?? 0,
        packagePath,
        snapshot: { task },
        firstEvent,
      });
    entityKeys.add(`task\0${row.taskId}`);
  }
  for (const decision of cold.decisions) {
    if (!decisions.has(decision.decisionId))
      decisions.set(decision.decisionId, {
        decisionId: decision.decisionId,
        workspaceRevision: 0,
        fields: {
          decision_id: decision.decisionId,
          state: decision.state,
          title: decision.title,
          question: decision.question,
          risk_tier: decision.riskTier ?? "medium",
          urgency: decision.urgency ?? "medium",
          vertical: decision.vertical ?? "software/coding",
          preset: decision.preset ?? "standard-task",
          decision_class: decision.decisionClass ?? "ordinary",
          applies_json: JSON.stringify({
            modules: decision.moduleKeys,
            productLines: decision.productLineKeys,
            ...(decision.actionKeys === undefined ? {} : { actions: decision.actionKeys }),
          }),
          proposer_json: JSON.stringify(migrationOracleActor.principal),
          arbiter_json: null,
          proposed_at: decision.proposedAt ?? null,
          decided_at: decision.decidedAt ?? null,
          provenance_json: JSON.stringify(decision.provenance ?? []),
        },
        chosen: decision.chosenRecords,
        rejected: decision.rejectedRecords,
        claims: decision.claimRecords,
      });
    entityKeys.add(`decision\0${decision.decisionId}`);
  }
  for (const fact of cold.facts) {
    if (!facts.has(fact.factId))
      facts.set(fact.factId, {
        factId: fact.factId,
        workspaceRevision: 0,
        fields: {
          ...(fact.taskId ? { taskId: fact.taskId } : {}),
          factId: fact.factId,
          statement: fact.statement,
          evidenceSource: fact.source,
          observedAt: fact.observedAt,
          confidence: fact.confidence,
          memoryClass: fact.memoryClass,
          memoryTags: fact.memoryTags,
          provenance: fact.provenance,
        },
      });
    entityKeys.add(`fact\0${fact.factId}`);
  }
  for (const edge of cold.truth.edges) {
    if (!relations.has(edge.relationId))
      relations.set(edge.relationId, {
        relationId: edge.relationId,
        workspaceRevision: 0,
        row: edge,
        originalFields: { ...edge },
      });
  }
  for (const execution of legacyExecutions(layout.authoredRoot)) {
    if (!executions.has(execution.id))
      executions.set(execution.id, { executionId: execution.id, workspaceRevision: 0, fields: execution.fields });
    entityKeys.add(`execution\0${execution.id}`);
  }
  return {
    ...base,
    basis: "rebuilt-source",
    databasePath: "<rebuilt-from-committed-source>",
    tasks,
    decisions,
    facts,
    relations,
    executions,
    entityKeys,
    coverageCount: Math.max(
      base.coverageCount,
      cold.decisions.flatMap(({ claimRecords }) => claimRecords).filter(({ loadBearing }) => loadBearing).length,
    ),
  };
}

/** The source's projection cache as the format observation reports it: relative to the source root. */
function sourceProjectionPath(sourceRoot: string): string {
  return path
    .relative(resolveHarnessLayout(sourceRoot).rootDir, resolveHarnessLayout(sourceRoot).taskProjectionPath)
    .split(path.sep)
    .join("/");
}

function emptyOracle(sourceRoot: string, inspection: MigrationEventInspection): MigrationProjectionOracle {
  return {
    basis: "rebuilt-source",
    formatObservations: [
      ...inspection.observations,
      {
        code: "source_projection_rebuilt",
        sourcePath: sourceProjectionPath(sourceRoot),
        detail: "rebuilt a disposable oracle from committed authored packages (the source predates canonical events)",
        treatment: "rebuilt_read_only",
      },
    ],
    databasePath: "<rebuilt-from-committed-source>",
    watermark: 0,
    eventHeadRevision: inspection.eventHeadRevision,
    tasks: new Map(),
    decisions: new Map(),
    facts: new Map(),
    relations: new Map(),
    normalizedRelationMigrationEntities: new Map(),
    executions: new Map(),
    agents: new Map(),
    schedules: new Map(),
    runtimeSessions: new Map(),
    entityKeys: new Set(),
    coverageCount: 0,
  };
}

function normalizeKnownLegacyEvent(
  raw: unknown,
  syntheticBlobs: Map<string, Uint8Array>,
): PersistedCanonicalEventV1 | null {
  if (!isMigrationImportRecord(raw) || !isMigrationImportRecord(raw.payload)) return null;
  if (raw.schema === "fact-event/v1") {
    const payload = raw.payload;
    if (
      typeof raw.eventId !== "string" ||
      typeof raw.opId !== "string" ||
      !Number.isSafeInteger(raw.workspaceRevision) ||
      typeof raw.factId !== "string" ||
      typeof raw.occurredAt !== "string" ||
      !isMigrationImportRecord(raw.actor) ||
      !Array.isArray(payload.provenance)
    )
      return null;
    const legacySupersedes = isMigrationImportRecord(payload.supersedes) ? payload.supersedes : null,
      legacyFactId =
        typeof legacySupersedes?.factRef === "string"
          ? /(?:^|\/)(F-[0-9A-HJKMNP-TV-Z]{8})$/u.exec(legacySupersedes.factRef)?.[1]
          : undefined;
    try {
      const compiled = compileFactWrite({
        event: createFactEvent({
          eventId: raw.eventId,
          workspaceRevision: raw.workspaceRevision as number,
          opId: raw.opId,
          ...(typeof raw.taskId === "string" ? { taskId: raw.taskId } : {}),
          factId: raw.factId,
          actor: raw.actor as never,
          source: raw.source as never,
          occurredAt: raw.occurredAt,
          payload: {
            statement: String(payload.statement),
            evidenceSource: String(payload.evidenceSource),
            observedAt: String(payload.observedAt),
            confidence: payload.confidence as never,
            memoryClass: payload.memoryClass as never,
            memoryTags: Array.isArray(payload.memoryTags) ? (payload.memoryTags as never) : [],
            provenance: canonicalMigrationProvenance(payload.provenance) as never,
            ...(legacyFactId && legacySupersedes
              ? {
                  supersedes: {
                    factRef: `fact/${legacyFactId}`,
                    rationale: String(legacySupersedes.rationale),
                  },
                }
              : {}),
          },
        }),
      });
      syntheticBlobs.set(compiled.blobs[0].sha256, Buffer.from(compiled.blobs[0].body));
      return compiled.event;
    } catch (error) {
      consumeKnownError(error);
      return null;
    }
  }
  if (raw.schema === "migration-import-event/v1" && isMigrationImportRecord(raw.payload.entity)) {
    const normalized = normalizePersistedCanonicalEvent(
      raw as unknown as PersistedCanonicalEventV1,
    ) as unknown as Record<string, unknown>;
    if (!isMigrationImportRecord(normalized.payload) || !isMigrationImportRecord(normalized.payload.entity))
      return null;
    const entity = normalized.payload.entity,
      currentEntity =
        entity.kind === "task"
          ? { ...entity, provenance: "imported_snapshot" }
          : entity.kind === "fact" && isMigrationImportRecord(entity.fact) && Array.isArray(entity.fact.provenance)
            ? { ...entity, fact: { ...entity.fact, provenance: canonicalMigrationProvenance(entity.fact.provenance) } }
            : entity,
      candidate = { ...normalized, payload: { ...normalized.payload, entity: currentEntity } };
    try {
      return normalizePersistedCanonicalEvent(
        parseCanonicalEvent(serializePersistedCanonicalEvent(candidate as unknown as PersistedCanonicalEventV1)),
      );
    } catch (error) {
      consumeKnownError(error);
      return null;
    }
  }
  return null;
}

function normalizeScheduleFacet(
  sourceRoot: string,
  event: PersistedCanonicalEventV1,
  sourcePath: string,
  observations: MigrationFormatObservation[],
  syntheticBlobs: Map<string, Uint8Array>,
): PersistedCanonicalEventV1 {
  if (event.schema !== "schedule-event/v1" || !("declarationDocumentClaim" in event.payload)) return event;
  const claim = event.payload.declarationDocumentClaim,
    readBlob = sourceBlobReader(sourceRoot, syntheticBlobs),
    bytes = readBlob(claim.sha256);
  if (bytes === null) return event;
  let actual: unknown;
  try {
    actual = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch (error) {
    consumeKnownError(error);
    return event;
  }
  const { status: _status, ...definition } = event.payload.schedule,
    expected = definition;
  if (stableStringify(actual) === stableStringify(expected)) return event;
  if (stableStringify(actual) !== stableStringify(event.payload.schedule)) return event;
  const body = `${JSON.stringify(expected, null, 2)}\n`,
    sha256 = sha256Text(body),
    next = {
      ...event,
      payload: {
        ...event.payload,
        declarationDocumentClaim: { ...claim, sha256, size: Buffer.byteLength(body) },
      },
    } as PersistedCanonicalEventV1;
  syntheticBlobs.set(sha256, Buffer.from(body));
  observations.push({
    code: "schedule_definition_facet_mismatch",
    sourcePath,
    detail:
      `accepted historical schedule ${event.entity.id}: ` +
      `declaration blob ${claim.sha256} contains the full schedule instead of only the definition facet`,
    treatment: "accepted_truth_gap",
  });
  return next;
}

function sourceBlobReader(sourceRoot: string, synthetic: ReadonlyMap<string, Uint8Array>) {
  const authoredRoot = resolveHarnessLayout(sourceRoot).authoredRoot;
  return (sha256: string): Uint8Array | null => {
    const held = synthetic.get(sha256);
    if (held !== undefined) return held;
    for (const candidate of [
      path.join(authoredRoot, "objects", "sha256", sha256),
      path.join(authoredRoot, "objects", "sha256", sha256.slice(0, 2), sha256.slice(2)),
    ])
      try {
        return readFileSync(candidate);
      } catch (error) {
        consumeKnownError(error);
      }
    return null;
  };
}

function contentHashes(event: PersistedCanonicalEventV1): readonly string[] {
  const values: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!isMigrationImportRecord(value)) return;
    if (typeof value.sha256 === "string" && /^[0-9a-f]{64}$/u.test(value.sha256)) values.push(value.sha256);
    Object.values(value).forEach(visit);
  };
  visit(event);
  return [...new Set(values)];
}

function earliestTaskEvents(events: readonly PersistedCanonicalEventV1[]) {
  const rows = new Map<
    string,
    { readonly eventId: string; readonly occurredAt: string; readonly workspaceRevision: number }
  >();
  for (const event of events) {
    const taskId =
      "taskId" in event && typeof event.taskId === "string"
        ? event.taskId
        : event.schema === "migration-import-event/v1" && event.payload.entity.kind === "task"
          ? event.payload.entity.task.taskId
          : null;
    if (taskId !== null && !rows.has(taskId))
      rows.set(taskId, {
        eventId: event.eventId,
        occurredAt: event.occurredAt,
        workspaceRevision: event.workspaceRevision,
      });
  }
  return rows;
}

function legacyExecutions(authoredRoot: string): readonly {
  readonly id: string;
  readonly fields: Readonly<Record<string, unknown>>;
}[] {
  return files(path.join(authoredRoot, "tasks"))
    .filter((file) => /\/executions\/[^/]+\.md$/u.test(portable(file)))
    .flatMap((file) => {
      const body = new TextDecoder("utf-8", { fatal: true }).decode(
        readAuthoredDocumentBytes(authoredRoot, path.relative(authoredRoot, file)),
      );
      try {
        const fields = JSON.parse(body) as unknown;
        if (!isMigrationImportRecord(fields)) return [];
        const id = typeof fields.execution_id === "string" ? fields.execution_id : path.basename(file, ".md");
        return [{ id, fields }];
      } catch (error) {
        consumeKnownError(error);
        return [{ id: path.basename(file, ".md"), fields: { rawBody: body } }];
      }
    });
}

function jsonFiles(root: string): readonly string[] {
  return files(root).filter((file) => file.endsWith(".json"));
}

function files(root: string): readonly string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .flatMap((entry) => {
        const target = path.join(root, entry.name);
        return entry.isDirectory() ? files(target) : entry.isFile() ? [target] : [];
      })
      .sort();
  } catch (error) {
    consumeKnownError(error);
    return [];
  }
}

function readHeadRevision(eventsRoot: string): number | null {
  try {
    const authoredRoot = path.dirname(eventsRoot),
      value = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(readAuthoredDocumentBytes(authoredRoot, "events/head.json")),
      ) as unknown;
    return isMigrationImportRecord(value) && Number.isSafeInteger(value.revision) ? (value.revision as number) : null;
  } catch (error) {
    consumeKnownError(error);
    return null;
  }
}

function containsSchema(value: unknown, schema: string): boolean {
  if (Array.isArray(value)) return value.some((entry) => containsSchema(entry, schema));
  return isMigrationImportRecord(value)
    ? value.schema === schema || Object.values(value).some((entry) => containsSchema(entry, schema))
    : false;
}

function isLegacyMigrationTaskWithoutProvenance(value: unknown): boolean {
  if (!isMigrationImportRecord(value) || value.schema !== "migration-import-event/v1") return false;
  const payload = isMigrationImportRecord(value.payload) ? value.payload : null,
    entity = payload !== null && isMigrationImportRecord(payload.entity) ? payload.entity : null;
  return entity?.kind === "task" && !Object.hasOwn(entity, "provenance");
}

function migrationErrorCode(error: unknown): string | null {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : null;
}

function cleanScalar(value: string): string {
  try {
    const parsed = JSON.parse(value) as unknown;
    return typeof parsed === "string" ? parsed : value;
  } catch {
    return value;
  }
}

function portable(value: string): string {
  return value.split(path.sep).join("/");
}

/** Owns disposable authored bytes for ordered planning; it never opens an accepting ledger. */
export function createMigrationPlanningWorkspace(sourceRoot: string): {
  readonly rootDir: string;
  readonly stage: (bundle: CanonicalWriteBundle) => void;
  readonly close: () => void;
} {
  const sourceLayout = resolveHarnessLayout(sourceRoot),
    sourceAuthoredRoot = sourceLayout.authoredRoot,
    sourceLocalRoot = existsSync(sourceLayout.localRoot)
      ? realpathSync.native(sourceLayout.localRoot)
      : sourceLayout.localRoot;
  const { directory: rootDir, close } = createHostScratchDirectory("migrationPlanning");
  try {
    const authoredRoot = resolveHarnessLayout(rootDir).authoredRoot;
    /* @gate-identity non-state/environment-io.6873cfbd268957bd */ mkdirSync(path.dirname(authoredRoot), {
      recursive: true,
    });
    if (existsSync(sourceAuthoredRoot))
      /* @gate-identity non-state/environment-io.86fb0c028d105218 */ cpSync(
        realpathSync.native(sourceAuthoredRoot),
        authoredRoot,
        {
          recursive: true,
          dereference: false,
          filter: (source) => path.basename(source) !== ".git" && source !== sourceLocalRoot,
        },
      );
    else /* @gate-identity non-state/environment-io.32dc7fc6cbd587cd */ mkdirSync(authoredRoot, { recursive: true });
    // Layout discovery must remain confined to this fresh scratch workspace.
    const scratchConfig = path.join(authoredRoot, "harness.yaml");
    removeAuthored(scratchConfig);
    /* @gate-identity non-state/environment-io.e02399272b58363c */ writeFileSync(
      scratchConfig,
      "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    return { rootDir, stage: (bundle) => stageAuthored(bundle, authoredRoot), close };
  } catch (error) {
    close();
    throw error;
  }
}

function stageAuthored(bundle: CanonicalWriteBundle, authoredRoot: string): void {
  const blobs = new Map(bundle.blobs.map((blob) => [blob.sha256, Buffer.from(blob.body)]));
  const entity = bundle.event.schema === "migration-import-event/v1" ? bundle.event.payload.entity : null,
    claims = entity && "documentClaim" in entity ? [entity.documentClaim] : [];
  if (!entity)
    throw migrationImportError("invalid_store", `migration staging received unsupported ${bundle.event.schema}`);
  for (const claim of claims) {
    const body = blobs.get(claim.sha256);
    if (!body) throw migrationImportError("invalid_store", `staged document ${claim.path} has no content object`);
    const target = authoredPath(authoredRoot, claim.path);
    /* @gate-identity non-state/environment-io.70e4977de157f4d9 */ mkdirSync(path.dirname(target), { recursive: true });
    removeAuthored(target);
    const symbolicLink =
      entity?.kind === "repo-document" &&
      entity.nodeKind === "symbolic-link" &&
      entity.documentClaim.path === claim.path;
    if (symbolicLink)
      /* @gate-identity non-state/environment-io.d019bd23ffa62061 */ symlinkSync(body.toString("utf8"), target);
    else /* @gate-identity non-state/environment-io.b548a080b558cfef */ writeFileSync(target, body);
  }
}

function authoredPath(root: string, relative: string): string {
  const resolvedRoot = path.resolve(root),
    target = path.resolve(resolvedRoot, relative),
    prefix = `${resolvedRoot}${path.sep}`;
  if (!target.startsWith(prefix))
    throw migrationImportError("invalid_store", `staged document escapes authored root: ${relative}`);
  let parent = path.dirname(target);
  while (parent !== resolvedRoot) {
    if (lstatExists(parent) && lstatSync(parent).isSymbolicLink())
      throw migrationImportError("invalid_store", `staged document has a symbolic-link parent: ${relative}`);
    parent = path.dirname(parent);
  }
  return target;
}

function removeAuthored(target: string): void {
  if (!existsSync(target) && !lstatExists(target)) return;
  /* @gate-identity non-state/environment-io.53b511126c97e1e8 */ rmSync(target, { recursive: true, force: true });
}

function lstatExists(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
