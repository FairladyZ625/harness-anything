import {
  generatedTaskActionProtocolDeclarations,
  type GeneratedTaskActionProtocolDeclaration,
} from "./daemon-protocol-commands-task.ts";
import type { artifactEntityImportActionInput } from "@harness-anything/kernel";
import type { CloseoutAssessment } from "@harness-anything/kernel/internal/domain/closeout-readiness";
import { DAEMON_TASK_SNAPSHOT_LIST_SCHEMA } from "./daemon-protocol-schema-ids.ts";
import {
  consent,
  exactRecord,
  execution,
  gate,
  integer,
  iteration,
  lease,
  nonEmpty,
  recordWith,
  review,
  reviewDisposition,
  sha,
  statusWord,
  stringArray,
  task,
  taskWorkspaceView,
  validationEntityId,
  validationError,
  validationValueAtPath,
  warningArray,
  recordShapeError,
} from "./daemon-protocol-validate-entities.ts";
import {
  awaitsAskKindWords,
  blockingLabelWords,
  packageDispositionWords,
  relationFreshnessWords,
  relationStateWords,
  taskBoardColumnWords,
  taskCapabilityIdWords,
  taskCapabilityReasonWords,
  taskDeliveryStageWords,
  taskPhaseReasonWords,
  taskPhaseStepWords,
  relationStrengthWords,
  taskStatusWords,
} from "./daemon-protocol-vocabulary.ts";
import { isJsonObject, type JsonObject, validationValueSummary } from "./json-rpc-types.ts";
import type { DaemonTaskSnapshotInvalidRow } from "./daemon-protocol-results.ts";

export const availabilityFields = ["consents", "gateWitnesses"] as const,
  snapshotBaseFields = [
    "revision",
    "task",
    "executions",
    "reviews",
    "edgesTaken",
    "lease",
    "decisionRelations",
  ] as const,
  // Snapshot fields only some snapshots carry: reviewDispositions arrives with overridden consents,
  // forwardedCuts with a journal that recorded the owner's forward adjudications.
  snapshotOptionalFields = [
    "reviewDispositions",
    "reviewResponses",
    "forwardedCuts",
    "siblingResolution",
    "externalResolution",
  ] as const;

const artifactEntityImportProtocolInput = Object.freeze({
  schema: "entity-action-input/v1",
  fields: Object.freeze([
    { field: "entityKind", type: "string", required: true },
    { field: "locator", type: "string", required: true },
    { field: "expectedVersion", type: "number", required: true },
    { field: "mode", type: "string", required: false },
    { field: "locatorKind", type: "string", required: false },
    { field: "contentVersion", type: "string", required: false },
    { field: "title", type: "string", required: false },
    { field: "entityId", type: "string", required: false },
    { field: "sourceIdentity", type: "string", required: false },
    { field: "idempotencyKey", type: "string", required: false },
    { field: "dryRun", type: "boolean", required: false },
    { field: "attributes", type: "json-object", required: false },
  ]),
  exactlyOneOf: Object.freeze([]),
} as const satisfies typeof artifactEntityImportActionInput);

// task-artifact-add is a protocol command rather than a generated lifecycle Action, but it
// still crosses repo.task.run's closed Action boundary. Keep its transport shape explicit here so
// metadata such as the CLI-only coordinate marker cannot silently enter the Action object.
const taskArtifactAddProtocolInput = Object.freeze({
  schema: "entity-action-input/v1",
  fields: Object.freeze([
    { field: "taskId", type: "string", required: true },
    { field: "source", type: "string", required: false },
    { field: "content", type: "string", required: false },
    { field: "destination", type: "string", required: false },
    { field: "squadRunId", type: "string", required: false, regex: "^squad_[a-f0-9]{24}$" },
  ]),
  exactlyOneOf: Object.freeze([]),
} as const satisfies GeneratedTaskActionProtocolDeclaration["input"]);

const taskPrTargetProtocolInput = Object.freeze({
  schema: "entity-action-input/v1",
  fields: Object.freeze([{ field: "taskId", type: "string", required: true, regex: "^[A-Za-z0-9_-]{1,96}$" }]),
  exactlyOneOf: Object.freeze([]),
} as const satisfies GeneratedTaskActionProtocolDeclaration["input"]);

const taskLandProtocolInput = Object.freeze({
  schema: "entity-action-input/v1",
  fields: Object.freeze([
    { field: "taskId", type: "string", required: true, regex: "^[A-Za-z0-9_-]{1,96}$" },
    { field: "executionId", type: "string", required: false, regex: "^[A-Za-z0-9_-]{1,96}$" },
    { field: "rationale", type: "string", required: false, maxLength: 8 * 1024 },
  ]),
  exactlyOneOf: Object.freeze([]),
} as const satisfies GeneratedTaskActionProtocolDeclaration["input"]);

const customTaskActionProtocolEntries: readonly (readonly [string, GeneratedTaskActionProtocolDeclaration])[] = [
  ["task-pr-status", { input: taskPrTargetProtocolInput } as unknown as GeneratedTaskActionProtocolDeclaration],
  ["task-pr-rerun-failed", { input: taskPrTargetProtocolInput } as unknown as GeneratedTaskActionProtocolDeclaration],
  ["task-pr-update-branch", { input: taskPrTargetProtocolInput } as unknown as GeneratedTaskActionProtocolDeclaration],
  ["task-land", { input: taskLandProtocolInput } as unknown as GeneratedTaskActionProtocolDeclaration],
];

const taskActionProtocolByIngress: ReadonlyMap<string, GeneratedTaskActionProtocolDeclaration> = new Map([
  ...generatedTaskActionProtocolDeclarations.map((action) => [action.execution.ingress, action] as const),
  ...customTaskActionProtocolEntries,
]);

// The declaration set is closed, so each pattern compiles once and is memoized by its source.
const actionPatternCache = new Map<string, RegExp>();
function actionPattern(regex: string): RegExp {
  let compiled = actionPatternCache.get(regex);
  if (compiled === undefined) {
    compiled = new RegExp(regex, "u");
    actionPatternCache.set(regex, compiled);
  }
  return compiled;
}

export function validateCatalogActionPayload(value: JsonObject): readonly string[] {
  const action = (value.payload as JsonObject).action;
  if (!isJsonObject(action) || typeof action.kind !== "string") return [];
  const declaration = taskActionProtocolByIngress.get(action.kind);
  if (declaration) return validateProjectedTaskActionInput(action.kind, declaration.input, action);
  if (action.kind === "task-artifact-add")
    return validateProjectedTaskActionInput(action.kind, taskArtifactAddProtocolInput, action);
  if (action.kind === "entity-import")
    return [
      ...validateProjectedTaskActionInput(action.kind, artifactEntityImportProtocolInput, action),
      ...(action.mode !== undefined && !["reference", "snapshot"].includes(String(action.mode))
        ? [validationError("action:entity-import", "action.mode", action.mode, "must be reference or snapshot")]
        : []),
      ...(action.locatorKind !== undefined &&
      !["repository-path", "url", "external-key", "local-path"].includes(String(action.locatorKind))
        ? [
            validationError(
              "action:entity-import",
              "action.locatorKind",
              action.locatorKind,
              "must be repository-path, url, external-key, or local-path",
            ),
          ]
        : []),
    ];
  return [];
}

function validateProjectedTaskActionInput(
  ingress: string,
  input: GeneratedTaskActionProtocolDeclaration["input"],
  record: Readonly<Record<string, unknown>>,
): readonly string[] {
  // A remote-edge serializer expands --from-file/--json-input packets before the action
  // crosses the boundary. Those packet fields are declared on the CLI facet rather than as
  // top-level action fields, but they remain part of the same generated ingress contract.
  const packetFields = input.fields.flatMap((field) => field.cli?.jsonAllowedFields ?? []),
    requiredPacketFields = input.fields.flatMap((field) => field.cli?.jsonFields ?? []),
    allowed = new Set(["kind", "executor", ...input.fields.map(({ field }) => field), ...packetFields]),
    entityId = validationEntityId(record, ["taskId", "executionId"], `action:${ingress}`),
    errors = Object.keys(record)
      .filter((field) => !allowed.has(field))
      .map((field) =>
        validationError(entityId, `action.${field}`, record[field], "is not declared by the Action input schema"),
      );
  const hasPacketSource = Object.hasOwn(record, "fromFile") || Object.hasOwn(record, "jsonInput");
  if (!hasPacketSource)
    for (const field of requiredPacketFields)
      if (!Object.hasOwn(record, field))
        errors.push(validationError(entityId, `action.${field}`, undefined, "field is required"));
  for (const field of input.fields) {
    const item = record[field.field],
      type = field.type;
    if (field.required && (item === undefined || item === "")) {
      errors.push(validationError(entityId, `action.${field.field}`, item, "field is required"));
      continue;
    }
    if (item === undefined) continue;
    const valid =
      (type === "string" && typeof item === "string" && item.length > 0) ||
      (type === "number" && Number.isSafeInteger(item) && Number(item) >= 0) ||
      (type === "boolean" && typeof item === "boolean") ||
      (type === "string-array" && Array.isArray(item) && item.every((entry) => typeof entry === "string")) ||
      (type === "fact-hold-array" &&
        Array.isArray(item) &&
        item.every(
          (entry) =>
            typeof entry === "object" &&
            entry !== null &&
            typeof (entry as { readonly factRef?: unknown }).factRef === "string" &&
            typeof (entry as { readonly rationale?: unknown }).rationale === "string",
        )) ||
      // A declared object field is admitted as an object here and judged for content by the schema that owns
      // its vocabulary; this layer has no way to know a runtime-declared Kind's attribute names.
      (type === "json-object" && isJsonObject(item)) ||
      (type === "json-object-array" && Array.isArray(item) && item.every((entry) => isJsonObject(entry)));
    if (!valid) errors.push(validationError(entityId, `action.${field.field}`, item, `must be ${type}`));
    if (field.enum && !field.enum.includes(String(item)))
      errors.push(validationError(entityId, `action.${field.field}`, item, `must be one of ${field.enum.join(", ")}`));
    if (field.regex && typeof item === "string" && !actionPattern(field.regex).test(item))
      errors.push(validationError(entityId, `action.${field.field}`, item, "does not match its Action input pattern"));
  }
  for (const group of input.exactlyOneOf) {
    // The edge serializer consumes a declared packet source and sends its fields expanded on
    // the action. At daemon RPC ingress, require one source only when the source itself is still
    // present; otherwise validate the expanded packet fields above.
    if (
      group.every((field) => input.fields.some((candidate) => candidate.field === field && candidate.cli?.codec)) &&
      group.every((field) => record[field] === undefined)
    )
      continue;
    const present = group.filter((field) => record[field] !== undefined);
    if (present.length !== 1)
      errors.push(
        validationError(
          entityId,
          `action.[${group.join("|")}]`,
          Object.fromEntries(group.map((field) => [field, record[field]])),
          "requires exactly one declared field",
        ),
      );
  }
  return errors;
}

export function validateSessionEnvironment(value: unknown): string[] {
  if (value === undefined) return [];
  const entityId = validationEntityId(
    value,
    ["HARNESS_ACTOR", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CLAUDE_CODE_SESSION_ID"],
    "session:<unknown>",
  );
  if (!isJsonObject(value)) return [validationError(entityId, "sessionEnvironment", value, "must be an object")];
  const allowed = ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "HARNESS_ACTOR"],
    unknown = Object.keys(value).find((field) => !allowed.includes(field));
  if (unknown)
    return [validationError(entityId, `sessionEnvironment.${unknown}`, value[unknown], "field is not declared")];
  const invalidValue = Object.entries(value).find(([, item]) => typeof item !== "string" || item.trim().length === 0);
  if (invalidValue)
    return [
      validationError(entityId, `sessionEnvironment.${invalidValue[0]}`, invalidValue[1], "must be a non-empty string"),
    ];
  if (
    typeof value.HARNESS_ACTOR === "string" &&
    !/^agent:[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value.HARNESS_ACTOR.trim())
  )
    return [validationError(entityId, "sessionEnvironment.HARNESS_ACTOR", value.HARNESS_ACTOR, "must use agent:<id>")];
  return [];
}

export function snapshot(value: unknown, availability: unknown): boolean {
  return snapshotFailurePaths(value, availability).length === 0;
}

export function placement(value: unknown): boolean {
  return (
    exactRecord(value, [
      "productLines",
      "spawningDecisionIds",
      "parentTaskId",
      "origin",
      "engine",
      "packageDisposition",
      "provenance",
    ]) &&
    stringArray(value.productLines) &&
    stringArray(value.spawningDecisionIds) &&
    (value.parentTaskId === null || nonEmpty(value.parentTaskId)) &&
    ["native", "archival", "external"].includes(String(value.origin)) &&
    nonEmpty(value.engine) &&
    statusWord(packageDispositionWords, value.packageDisposition) &&
    Array.isArray(value.provenance) &&
    value.provenance.every(
      (row) =>
        exactRecord(row, ["kind", "ref"]) &&
        ["l2", "decision-relation", "canonical-event"].includes(String(row.kind)) &&
        nonEmpty(row.ref),
    )
  );
}

export function executionEvidence(value: unknown): boolean {
  return (
    exactRecord(value, ["executionId", "origin", "outputs"]) &&
    nonEmpty(value.executionId) &&
    (value.origin === "native" || value.origin === "archival") &&
    Array.isArray(value.outputs) &&
    value.outputs.every(
      (output) =>
        exactRecord(output, ["evidenceId", "locator", "substrate", "checkerReceiptRef", "checkerResult"]) &&
        /^evidence_[0-9a-f]{24}$/u.test(String(output.evidenceId)) &&
        nonEmpty(output.locator) &&
        ["repository-path", "uri", "canonical-event", "opaque"].includes(String(output.substrate)) &&
        (output.checkerReceiptRef === null || nonEmpty(output.checkerReceiptRef)) &&
        ["pass", "fail", "unknown"].includes(String(output.checkerResult)) &&
        (output.checkerResult === "unknown" || output.checkerReceiptRef !== null),
    )
  );
}

// The kernel's CloseoutAssessment is the contract source. The `satisfies` anchor keeps its wire
// shape closed when the assessment changes.
const closeoutAssessmentFieldNames = Object.keys({
  readiness: true,
  executionId: true,
  blocker: true,
  consentReviewId: true,
  gates: true,
} satisfies Record<keyof CloseoutAssessment, true>);

export function closeoutAssessment(value: unknown): boolean {
  if (
    !recordWith(value, ["readiness", "gates"]) ||
    Object.keys(value).some((key) => !closeoutAssessmentFieldNames.includes(key)) ||
    !["not_required", "missing", "incomplete", "ready", "passed", "failed"].includes(String(value.readiness)) ||
    (value.executionId !== undefined && !nonEmpty(value.executionId)) ||
    (value.consentReviewId !== undefined &&
      (value.blocker !== "consent" || !nonEmpty(value.consentReviewId) || !nonEmpty(value.executionId))) ||
    (value.blocker !== undefined &&
      !["execution", "review_pending", "review_rejected", "consent", "gate", "lineage", "projection_unknown"].includes(
        String(value.blocker),
      )) ||
    !Array.isArray(value.gates)
  )
    return false;
  return value.gates.every(
    (gate) =>
      recordWith(gate, ["gateId", "status"]) &&
      Object.keys(gate).every((key) => ["gateId", "status", "ok", "detail", "attestation"].includes(key)) &&
      Object.hasOwn(gate, "ok") &&
      nonEmpty(gate.gateId) &&
      ["passed", "waived", "failed", "missing", "signoff_missing", "unknown", "not_applicable"].includes(
        String(gate.status),
      ) &&
      (typeof gate.ok === "boolean" || gate.ok === null) &&
      (gate.status === "unknown" || gate.status === "not_applicable"
        ? gate.ok === null
        : gate.ok === (gate.status === "passed" || gate.status === "waived")) &&
      (gate.detail === undefined || nonEmpty(gate.detail)) &&
      (gate.attestation === undefined ||
        (exactRecord(gate.attestation, ["mode", "adapterId", "executionId"]) &&
          nonEmpty(gate.attestation.adapterId) &&
          nonEmpty(gate.attestation.executionId) &&
          ((gate.attestation.mode === "approve" && (gate.status === "missing" || gate.status === "signoff_missing")) ||
            (gate.attestation.mode === "override" && (gate.status === "missing" || gate.status === "failed"))))),
  );
}

export function blockingAssessment(value: unknown): boolean {
  if (
    !exactRecord(value, ["taskId", "state", "label", "blockers", "warnings"]) ||
    !nonEmpty(value.taskId) ||
    !["blocked", "clear", "unknown"].includes(String(value.state)) ||
    !blockingLabelWords.includes(value.label as never) ||
    !stringArray(value.warnings) ||
    !Array.isArray(value.blockers)
  )
    return false;
  return value.blockers.every((blocker) =>
    recordWith(blocker, ["kind"]) && blocker.kind === "awaits"
      ? exactRecord(blocker, ["relationId", "kind", "sourceTaskId", "personId", "askKind", "question"]) &&
        [blocker.relationId, blocker.sourceTaskId, blocker.personId, blocker.question].every(nonEmpty) &&
        statusWord(awaitsAskKindWords, blocker.askKind)
      : recordWith(blocker, ["relationId", "kind", "sourceTaskId", "targetTaskId"]) &&
        Object.keys(blocker).every((key) =>
          ["relationId", "kind", "sourceTaskId", "targetTaskId", "rationale"].includes(key),
        ) &&
        blocker.kind === "depends-on" &&
        [blocker.relationId, blocker.sourceTaskId, blocker.targetTaskId].every(nonEmpty) &&
        (blocker.rationale === undefined || nonEmpty(blocker.rationale)),
  );
}

/**
 * The `task-board-rows` projection on the wire. Column, capability id and rejection reason are all
 * closed word sets mirrored from the kernel judgment, so a row carrying free-text prose in `reason`
 * or an invented column is rejected at the boundary rather than rendered.
 */
export function boardPlacement(value: unknown): boolean {
  return (
    exactRecord(value, ["columnId", "rank"]) &&
    (value.columnId === null || statusWord(taskBoardColumnWords, value.columnId)) &&
    integer(value.rank) &&
    Number(value.rank) >= 0
  );
}

export function capabilityList(value: unknown): boolean {
  if (!Array.isArray(value) || value.length !== taskCapabilityIdWords.length) return false;
  return value.every(
    (capability, index) =>
      exactRecord(capability, ["id", "available", "reason"]) &&
      capability.id === taskCapabilityIdWords[index] &&
      typeof capability.available === "boolean" &&
      (capability.reason === null
        ? capability.available
        : !capability.available && statusWord(taskCapabilityReasonWords, capability.reason)),
  );
}

export function taskPhase(value: unknown): boolean {
  if (!exactRecord(value, ["index", "reason", "steps"])) return false;
  const steps = value.steps;
  if (
    !Array.isArray(steps) ||
    steps.length !== taskPhaseStepWords.length ||
    !taskPhaseStepWords.every((step, index) => steps[index] === step)
  )
    return false;
  return value.index === null
    ? statusWord(taskPhaseReasonWords, value.reason)
    : integer(value.index) && Number(value.index) >= 0 && Number(value.index) < steps.length && value.reason === null;
}

export function queryPageRow(value: unknown): boolean {
  return (
    exactRecord(value, ["limit", "cursor", "nextCursor"]) &&
    integer(value.limit) &&
    Number(value.limit) > 0 &&
    Number(value.limit) <= 500 &&
    (value.cursor === null || nonEmpty(value.cursor)) &&
    (value.nextCursor === null || nonEmpty(value.nextCursor))
  );
}

export function validateDaemonTaskSnapshotList(value: unknown): readonly string[] {
  const served = validateDaemonTaskSnapshotListServed(value);
  if (served.length || !isJsonObject(value) || !Array.isArray(value.rows)) return served;
  const unisolated = isolateDaemonTaskSnapshotRows(value.rows).invalidRows[0];
  return unisolated
    ? [`entity=${validationValueSummary(unisolated.taskId)} field=${unisolated.field} ${unisolated.message}`]
    : [];
}

/** The served-shape half an in-process exit judges: envelope fields plus the isolated-row
 * diagnostics. Row content was already judged by the producer — task-query-read.ts isolates bad
 * rows at build — so a same-process exit must not re-walk every row; the client inbound parse
 * escalates to the full validator because it trusts nothing across the wire. */
export function validateDaemonTaskSnapshotListServed(value: unknown): readonly string[] {
  const entityId = taskSnapshotListEntityId(value),
    shapeError = recordShapeError(entityId, value, DAEMON_TASK_SNAPSHOT_LIST_SCHEMA.required, [
      ...DAEMON_TASK_SNAPSHOT_LIST_SCHEMA.required,
      "page",
    ]);
  if (shapeError) return [shapeError];
  if (!isJsonObject(value)) return [];
  for (const [field, actual, valid, expectation] of [
    ["ok", value.ok, value.ok === true, "must be true"],
    ["status", value.status, value.status === "ready" || value.status === "pending", "must be ready or pending"],
    ["watermark", value.watermark, integer(value.watermark), "must be an integer"],
    ["sourceRevision", value.sourceRevision, integer(value.sourceRevision), "must be an integer"],
    ["warnings", value.warnings, warningArray(value.warnings), "must contain valid warnings"],
    ["page", value.page, value.page === undefined || queryPageRow(value.page), "must be a valid query page"],
    ["rows", value.rows, Array.isArray(value.rows), "must be an array"],
    ["invalidRows", value.invalidRows, Array.isArray(value.invalidRows), "must be an array"],
  ] as const)
    if (!valid) return [validationError(entityId, field, actual, expectation)];
  if (!Array.isArray(value.invalidRows) || !Array.isArray(value.rows)) return [];
  const invalidRowIndex = value.invalidRows.findIndex((row) => !invalidTaskSnapshotRow(row));
  if (invalidRowIndex >= 0)
    return [
      validationError(
        validationEntityId(value.invalidRows[invalidRowIndex], ["taskId"], entityId),
        `invalidRows[${invalidRowIndex}]`,
        value.invalidRows[invalidRowIndex],
        "must be a valid isolated-row diagnostic",
      ),
    ];
  return [];
}

export function isolateDaemonTaskSnapshotRows<T>(values: readonly T[]): {
  readonly rows: readonly T[];
  readonly invalidRows: readonly DaemonTaskSnapshotInvalidRow[];
} {
  const rows: T[] = [],
    invalidRows: DaemonTaskSnapshotInvalidRow[] = [];
  values.forEach((row, index) => {
    const errors = taskSnapshotRowErrors(row, index);
    if (errors.length === 0) rows.push(row);
    else invalidRows.push(...errors);
  });
  return { rows, invalidRows };
}

/**
 * Presence-required row fields. `deliveryStage` is deliberately absent here: it is newer than
 * running daemon builds, and the GUI's inbound parse attaches those builds (attach-only, the
 * completedAt precedent in isTaskSnapshotProjectionRow); a row without it validates, a row with
 * a bad value is isolated. The daemon's own producer always emits it.
 */
const attributionFields = [
  "createdByPersonId",
  "activeOrLatestPersonId",
  "originNodeId",
  "activeOrLatestNodeId",
] as const;
const taskSnapshotListRowFields = [
  ...attributionFields,
  "taskId",
  "packagePath",
  "generation",
  "workspaceRevision",
  "assignmentRevision",
  "createdAt",
  "completedAt",
  "updatedAt",
  "snapshot",
  "coordinationStatus",
  "snapshotAvailability",
  "closeoutAssessment",
  "blockingAssessment",
  "deliveryStage",
  "placement",
  "executionEvidence",
  "board",
  "visibility",
  "capabilities",
  "phase",
  "risk",
  "workspace",
] as const;

const requiredRowFields: readonly string[] = taskSnapshotListRowFields.filter(
  (field) =>
    field !== "deliveryStage" && field !== "assignmentRevision" && !attributionFields.some((id) => id === field),
);

function taskSnapshotRowErrors(value: unknown, index: number): readonly DaemonTaskSnapshotInvalidRow[] {
  const taskId = isJsonObject(value) && nonEmpty(value.taskId) ? value.taskId : "<unknown>",
    error = (field: string): DaemonTaskSnapshotInvalidRow => ({
      rowIndex: index,
      taskId,
      field: `rows[${index}]${field ? `.${field}` : ""}`,
      message:
        `actual=${validationValueSummary(field ? validationValueAtPath(value, field) : value)}: ` +
        "Task snapshot field is invalid.",
    });
  if (!isJsonObject(value)) return [error("")];
  const missing = requiredRowFields.find((field) => !Object.hasOwn(value, field));
  if (missing) return [error(missing)];
  const unknown = Object.keys(value).find((field) => !taskSnapshotListRowFields.includes(field as never));
  if (unknown) return [error(unknown)];
  const errors: DaemonTaskSnapshotInvalidRow[] = [];
  if (!nonEmpty(value.taskId)) errors.push(error("taskId"));
  if (value.packagePath !== null && !nonEmpty(value.packagePath)) errors.push(error("packagePath"));
  if (value.generation !== "v0" && value.generation !== "v1") errors.push(error("generation"));
  if (!integer(value.workspaceRevision)) errors.push(error("workspaceRevision"));
  if (value.assignmentRevision !== undefined && !integer(value.assignmentRevision))
    errors.push(error("assignmentRevision"));
  if (value.createdAt !== null && !nonEmpty(value.createdAt)) errors.push(error("createdAt"));
  if (value.completedAt !== null && !nonEmpty(value.completedAt)) errors.push(error("completedAt"));
  if (!nonEmpty(value.updatedAt)) errors.push(error("updatedAt"));
  for (const field of attributionFields) if (value[field] != null && !nonEmpty(value[field])) errors.push(error(field));
  if (!statusWord([...taskStatusWords, "unknown"], value.coordinationStatus)) errors.push(error("coordinationStatus"));
  if (!snapshot(value.snapshot, value.snapshotAvailability))
    errors.push(...snapshotFailurePaths(value.snapshot, value.snapshotAvailability).map(error));
  if (!closeoutAssessment(value.closeoutAssessment)) errors.push(error("closeoutAssessment"));
  if (!blockingAssessment(value.blockingAssessment)) errors.push(error("blockingAssessment"));
  if (value.deliveryStage != null && !statusWord(taskDeliveryStageWords, value.deliveryStage))
    errors.push(error("deliveryStage"));
  if (!placement(value.placement)) errors.push(error("placement"));
  if (!boardPlacement(value.board)) errors.push(error("board"));
  if (
    !exactRecord(value.visibility, ["archived", "noise"]) ||
    typeof value.visibility.archived !== "boolean" ||
    typeof value.visibility.noise !== "boolean"
  )
    errors.push(error("visibility"));
  if (!capabilityList(value.capabilities)) errors.push(error("capabilities"));
  if (!taskPhase(value.phase)) errors.push(error("phase"));
  if (!exactRecord(value.risk, ["flagged"]) || typeof value.risk.flagged !== "boolean") errors.push(error("risk"));
  if (!taskWorkspaceView(value.workspace)) errors.push(error("workspace"));
  if (!Array.isArray(value.executionEvidence)) errors.push(error("executionEvidence"));
  else
    value.executionEvidence.forEach((item, evidenceIndex) => {
      if (!executionEvidence(item)) errors.push(error(`executionEvidence[${evidenceIndex}]`));
    });
  return errors;
}

function invalidTaskSnapshotRow(value: unknown): boolean {
  if (
    !exactRecord(value, ["rowIndex", "taskId", "field", "message"]) ||
    !integer(value.rowIndex) ||
    Number(value.rowIndex) < 0 ||
    !nonEmpty(value.taskId) ||
    !nonEmpty(value.field) ||
    !nonEmpty(value.message) ||
    !value.message.startsWith("actual=")
  )
    return false;
  const rowPath = `rows[${value.rowIndex}]`;
  return value.field === rowPath || value.field.startsWith(`${rowPath}.`);
}

function snapshotFailurePaths(value: unknown, availability: unknown): readonly string[] {
  if (
    !exactRecord(availability, availabilityFields) ||
    availabilityFields.some((field) => availability[field] !== "known" && availability[field] !== "unknown")
  )
    return ["snapshotAvailability"];
  if (!isJsonObject(value)) return ["snapshot"];
  const known = availabilityFields.filter((field) => availability[field] === "known"),
    paths: string[] = [];
  if (
    !recordWith(value, [...snapshotBaseFields, ...known]) ||
    Object.keys(value).some(
      (field) =>
        !snapshotBaseFields.includes(field as never) &&
        !known.includes(field as never) &&
        !snapshotOptionalFields.includes(field as never),
    )
  )
    paths.push("snapshot");
  if (
    value.forwardedCuts !== undefined &&
    (!Array.isArray(value.forwardedCuts) ||
      value.forwardedCuts.some(
        (record) =>
          !exactRecord(record, ["executionId", "iteration"]) ||
          !nonEmpty(record.executionId) ||
          !iteration(record.iteration),
      ))
  )
    paths.push("snapshot.forwardedCuts");
  if (
    value.reviewDispositions !== undefined &&
    (!Array.isArray(value.reviewDispositions) || !value.reviewDispositions.every(reviewDisposition))
  )
    paths.push("snapshot.reviewDispositions");
  if (
    value.reviewResponses !== undefined &&
    (!Array.isArray(value.reviewResponses) ||
      value.reviewResponses.some(
        (response) =>
          !exactRecord(response, ["reviewId", "findingId", "disposition", "rationale", "actor", "respondedAt"]) ||
          !nonEmpty(response.reviewId) ||
          !nonEmpty(response.findingId) ||
          !["adopt", "rebut"].includes(String(response.disposition)) ||
          !nonEmpty(response.rationale) ||
          !isJsonObject(response.actor) ||
          !nonEmpty(response.respondedAt),
      ))
  )
    paths.push("snapshot.reviewResponses");
  if (!integer(value.revision)) paths.push("snapshot.revision");
  if (
    value.siblingResolution !== undefined &&
    (!exactRecord(value.siblingResolution, ["sourceTaskId", "rationale", "factRef"]) ||
      !nonEmpty(value.siblingResolution.sourceTaskId) ||
      !nonEmpty(value.siblingResolution.rationale) ||
      !nonEmpty(value.siblingResolution.factRef))
  )
    paths.push("snapshot.siblingResolution");
  if (
    value.externalResolution !== undefined &&
    (!exactRecord(value.externalResolution, ["commitSha", "rationale", "factRef"]) ||
      !sha(value.externalResolution.commitSha) ||
      !nonEmpty(value.externalResolution.rationale) ||
      !nonEmpty(value.externalResolution.factRef))
  )
    paths.push("snapshot.externalResolution");
  if (value.task !== null && !task(value.task)) paths.push("snapshot.task");
  for (const [field, validate] of [
    ["executions", execution],
    ["reviews", review],
  ] as const) {
    const rows = value[field];
    if (!Array.isArray(rows)) paths.push(`snapshot.${field}`);
    else rows.forEach((row, index) => !validate(row) && paths.push(`snapshot.${field}[${index}]`));
  }
  if (
    !Array.isArray(value.edgesTaken) ||
    value.edgesTaken.some(
      (edge) =>
        !exactRecord(edge, ["edgeId", "from", "to", "on", "actorRole", "reason", "commitSha", "iteration"]) ||
        !nonEmpty(edge.edgeId) ||
        !nonEmpty(edge.reason) ||
        (edge.commitSha !== null && !sha(edge.commitSha)) ||
        !iteration(edge.iteration),
    )
  )
    paths.push("snapshot.edgesTaken");
  if (value.lease !== null && !lease(value.lease)) paths.push("snapshot.lease");
  if (
    !Array.isArray(value.decisionRelations) ||
    value.decisionRelations.some(
      (relation) =>
        !exactRecord(relation, [
          "relationId",
          "sourceRef",
          "targetRef",
          "relationType",
          "state",
          "strength",
          "freshness",
        ]) ||
        ![relation.relationId, relation.sourceRef, relation.targetRef, relation.relationType].every(nonEmpty) ||
        !statusWord(relationStateWords, relation.state) ||
        !statusWord(relationStrengthWords, relation.strength) ||
        !statusWord(relationFreshnessWords, relation.freshness),
    )
  )
    paths.push("snapshot.decisionRelations");
  const validators = { consents: consent, gateWitnesses: gate };
  for (const field of known) {
    const rows = value[field];
    if (!Array.isArray(rows)) paths.push(`snapshot.${field}`);
    else rows.forEach((row, index) => !validators[field](row) && paths.push(`snapshot.${field}[${index}]`));
  }
  return [...new Set(paths)];
}

function taskSnapshotListEntityId(value: unknown): string {
  if (isJsonObject(value) && Array.isArray(value.rows)) {
    const rowId = validationEntityId(value.rows[0], ["taskId"], "");
    if (rowId) return rowId;
  }
  return "task-snapshot-list";
}
