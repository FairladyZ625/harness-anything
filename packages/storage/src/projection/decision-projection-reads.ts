import {
  DEFAULT_DECISION_LIST_PAGE_SIZE,
  type DecisionListReview,
  type DecisionListSummaryRow,
} from "@harness-anything/kernel/internal/ports/decision-projection-model.ts";
import type { DecisionDocumentState } from "@harness-anything/kernel";
import type { EventStreamPort } from "@harness-anything/kernel/internal/ports/task-projection-source.ts";
import type { DatabaseSync } from "node:sqlite";
import type { SessionProvenanceV1 } from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import type {
  DecisionAmendmentV1,
  DecisionContentPinV1,
  DecisionFulfillmentMode,
  DecisionJudgmentConsentV1,
  DecisionReviewOverrideV1,
  DecisionReviewResponseV1,
  DecisionReviewV1,
  DecisionState,
} from "@harness-anything/kernel/internal/domain/decision-event.ts";
import type { ActorIdentity } from "@harness-anything/kernel/internal/domain/write-chain.contract.ts";
import {
  decisionCapabilities,
  decisionClaimsOpen,
} from "@harness-anything/kernel/internal/domain/decision-board-projection.ts";
import { decisionCoverage } from "./decision-projection-coverage.ts";
import { decisionBodyFromDocument } from "./decision-projection-documents.ts";
import type {
  DecisionAgendaProjectionRow,
  DecisionAnchorRow,
  DecisionCoverageRow,
  DecisionListFilters,
  DecisionPageQuery,
  DecisionProjectionRow,
  DecisionRelationEdgeRow,
} from "@harness-anything/kernel";
import { ftsQuery } from "./fts-query.ts";
import { queryRows, type ProjectionSqlRow } from "./rebuildable-task-projection-sql.ts";
import { checkedPageLimit, decodePageCursor, encodePageCursor, type ProjectionPage } from "./task-query-projection.ts";
import { readRelationProjectionRows, readRelationProjectionRowsTargetingEntity } from "./relation-entity-projection.ts";

import { decisionIdSortKey, decisionLegacyId } from "./iso-timestamp-sql.ts";

export { decisionIdSortKey, decisionLegacyId };

export function readDecisionRow(
  db: DatabaseSync,
  decisionId: string,
  withBody = true,
  readBlob?: EventStreamPort["readContentBlob"],
): DecisionProjectionRow | null {
  return readDecisionRows(db, [decisionId], withBody, readBlob)[0] ?? null;
}

export function readDecisionRows(
  db: DatabaseSync,
  decisionIds: readonly string[],
  withBody = true,
  readBlob?: EventStreamPort["readContentBlob"],
): readonly DecisionProjectionRow[] {
  if (
    !Array.isArray(decisionIds) ||
    decisionIds.some((decisionId) => typeof decisionId !== "string" || decisionId.length === 0)
  )
    throw new Error("decision collection read requires non-empty string ids");
  if (decisionIds.length === 0) return [];
  return readDecisionCollection(
    db,
    "SELECT CAST(key AS INTEGER) AS request_order, value AS decision_id FROM json_each(?)",
    [JSON.stringify(decisionIds)],
    withBody,
    false,
    readBlob,
  );
}

function readDecisionCollection(
  db: DatabaseSync,
  requestedDecisions: string,
  values: readonly (string | number)[],
  withBody: boolean,
  withReview: boolean,
  readBlob?: EventStreamPort["readContentBlob"],
  withRelations = true,
): readonly DecisionProjectionRow[] {
  const skipHydration = !withRelations && !withBody && !withReview,
    bodyColumn = withBody ? "COALESCE(document.value_json, document_history.value_json)" : "NULL",
    bodyJoin = skipHydration
      ? ""
      : "LEFT JOIN document ON document.path = 'decisions/decision-' || decision.decision_id || '/decision.md' " +
        (withBody
          ? "LEFT JOIN document_history ON document_history.path = 'decisions/decision-' || decision.decision_id || '/decision.md'"
          : ""),
    materializationSql = skipHydration
      ? "NULL"
      : `CASE WHEN (decision.state IN ('rejected', 'superseded', 'outcome_retired')
        OR (decision.state = 'in_effect' AND decision.decision_class = 'ordinary'))
        AND document.path IS NULL
        AND NOT EXISTS (SELECT 1 FROM materialization_hold WHERE owner_ref = 'decision/' || decision.decision_id)
        THEN 'dematerialized_terminal' ELSE 'materialized' END`,
    relationsSql = skipHydration
      ? "'[]'"
      : `COALESCE((
        SELECT json_group_array(row_json) FROM (
          SELECT row_json FROM relation_edge
          WHERE owner_ref = 'decision/' || decision.decision_id ORDER BY relation_id
        )
      ), '[]')`;
  const sql = `WITH requested_decisions(request_order, decision_id) AS MATERIALIZED (
      ${requestedDecisions}
    )
    SELECT
      requested_decisions.request_order,
      decision.decision_id,
      decision.state,
      decision.title,
      decision.question,
      decision.risk_tier,
      decision.urgency,
      decision.vertical,
      decision.preset,
      decision.decision_class,
      decision.applies_json,
      decision.proposer_json,
      decision.arbiter_json,
      decision.proposed_at,
      decision.decided_at,
      decision.provenance_json,
      decision.workspace_revision,
      ${bodyColumn} AS body_document_json,
      ${withReview ? "decision.review_summary_json" : "NULL"} AS review_summary_json,
      ${materializationSql} AS materialization_state,
      COALESCE((
        SELECT json_group_array(
          json_object('kind', kind, 'option_id', option_id, 'text', text, 'rationale', rationale)
        )
        FROM (
          SELECT kind, option_id, text, rationale FROM decision_option
          WHERE decision_id = decision.decision_id ORDER BY kind, position
        )
      ), '[]') AS options_json,
      COALESCE((
        SELECT json_group_array(
          json_object(
            'claim_id', claim_id,
            'text', text,
            'load_bearing', load_bearing,
            'fulfillment', fulfillment
          )
        )
        FROM (
          SELECT claim_id, text, load_bearing, fulfillment FROM decision_claim
          WHERE decision_id = decision.decision_id ORDER BY position
        )
      ), '[]') AS claims_json,
      COALESCE((
        SELECT json_group_array(value_json) FROM (
          SELECT value_json FROM decision_judgment_consent
          WHERE decision_id = decision.decision_id ORDER BY workspace_revision
        )
      ), '[]') AS consents_json,
      COALESCE((
        SELECT json_group_array(value_json) FROM (
          SELECT value_json FROM decision_amendment
          WHERE decision_id = decision.decision_id ORDER BY workspace_revision
        )
      ), '[]') AS amendments_json,
      COALESCE((
        SELECT json_group_array(value_json) FROM (
          SELECT value_json FROM decision_content_pin
          WHERE decision_id = decision.decision_id ORDER BY workspace_revision
        )
      ), '[]') AS pins_json
      , COALESCE((
        SELECT json_group_array(value_json) FROM (
          SELECT value_json FROM decision_review_event
          WHERE decision_id = decision.decision_id AND kind = 'review' ORDER BY workspace_revision
        )
      ), '[]') AS reviews_json
      , COALESCE((
        SELECT json_group_array(value_json) FROM (
          SELECT value_json FROM decision_review_event
          WHERE decision_id = decision.decision_id AND kind = 'response' ORDER BY workspace_revision
        )
      ), '[]') AS review_responses_json
      , COALESCE((
        SELECT json_group_array(value_json) FROM (
          SELECT value_json FROM decision_review_event
          WHERE decision_id = decision.decision_id AND kind = 'override' ORDER BY workspace_revision
        )
      ), '[]') AS review_overrides_json
      , ${relationsSql} AS relations_json
    FROM requested_decisions JOIN decision ON decision.decision_id = requested_decisions.decision_id ${bodyJoin}`;
  // The request already assigns a unique position to each occurrence. Ordering
  // the joined payload in SQLite would copy all history and text into a temp B-tree.
  const ordered: DecisionProjectionRow[] = [];
  for (const row of queryRows<DecisionCollectionRecord>(db, sql, ...values))
    ordered[row.request_order] = decisionCollectionRow(row, withReview, readBlob);
  // Drop holes from missing ids and the one-based row_number() used for pages.
  return ordered.filter((row) => row !== undefined);
}

interface DecisionCollectionRecord extends ProjectionSqlRow {
  readonly request_order: number;
  readonly decision_id: string;
  readonly state: string;
  readonly title: string;
  readonly question: string;
  readonly risk_tier: string;
  readonly urgency: string;
  readonly vertical: string;
  readonly preset: string;
  readonly decision_class: string;
  readonly applies_json: string;
  readonly proposer_json: string;
  readonly arbiter_json: string | null;
  readonly proposed_at: string;
  readonly decided_at: string | null;
  readonly provenance_json: string;
  readonly workspace_revision: number;
  readonly body_document_json: string | null;
  readonly review_summary_json: string | null;
  readonly materialization_state: NonNullable<DecisionProjectionRow["materializationState"]> | null;
  readonly options_json: string;
  readonly claims_json: string;
  readonly consents_json: string;
  readonly amendments_json: string;
  readonly pins_json: string;
  readonly reviews_json: string;
  readonly review_responses_json: string;
  readonly review_overrides_json: string;
  readonly relations_json: string;
}

function decisionCollectionRow(
  row: DecisionCollectionRecord,
  withReview: boolean,
  readBlob?: EventStreamPort["readContentBlob"],
): DecisionProjectionRow {
  const decisionId = row.decision_id,
    state = row.state as DecisionState,
    legacyId = decisionLegacyId(decisionId),
    options = JSON.parse(row.options_json) as {
      readonly kind: string;
      readonly option_id: string;
      readonly text: string;
      readonly rationale: string | null;
    }[],
    claims = JSON.parse(row.claims_json) as {
      readonly claim_id: string;
      readonly text: string;
      readonly load_bearing: number;
      readonly fulfillment: DecisionFulfillmentMode | null;
    }[],
    consents = (JSON.parse(row.consents_json) as string[]).map(
      (value) => JSON.parse(value) as DecisionJudgmentConsentV1,
    ),
    amendments = (JSON.parse(row.amendments_json) as string[]).map((value) => JSON.parse(value) as DecisionAmendmentV1),
    pins = (JSON.parse(row.pins_json) as string[]).map((value) => JSON.parse(value) as DecisionContentPinV1),
    body =
      row.body_document_json === null ? null : decisionBodyFromDocument(decisionId, row.body_document_json, readBlob),
    reviews = (JSON.parse(row.reviews_json) as string[]).map((value) => JSON.parse(value) as DecisionReviewV1),
    reviewResponses = (JSON.parse(row.review_responses_json) as string[]).flatMap(
      (value) => JSON.parse(value) as DecisionReviewResponseV1[],
    ),
    reviewOverrides = (JSON.parse(row.review_overrides_json) as string[]).map(
      (value) => JSON.parse(value) as DecisionReviewOverrideV1,
    ),
    reviewState = { reviews, reviewResponses, reviewOverrides },
    relations = (JSON.parse(row.relations_json) as string[]).map((value) => {
      const edge = JSON.parse(value) as DecisionRelationEdgeRow;
      return {
        relation_id: edge.relationId,
        source: edge.sourceRef,
        target: edge.targetRef,
        type: edge.relationType,
        direction: edge.direction,
        strength: edge.strength,
        origin: edge.origin,
        rationale: edge.rationale,
        state: edge.state,
      };
    });
  return {
    schema: "decision-row/v1",
    decisionId,
    ...(legacyId ? { legacyId } : {}),
    path: `decisions/decision-${decisionId}/decision.md`,
    state,
    title: row.title,
    question: row.question,
    riskTier: row.risk_tier as DecisionProjectionRow["riskTier"],
    urgency: row.urgency as DecisionProjectionRow["urgency"],
    vertical: row.vertical,
    preset: row.preset,
    decisionClass: row.decision_class as DecisionProjectionRow["decisionClass"],
    appliesTo: JSON.parse(row.applies_json) as DecisionProjectionRow["appliesTo"],
    proposer: JSON.parse(row.proposer_json) as ActorIdentity,
    arbiter: row.arbiter_json === null ? null : (JSON.parse(row.arbiter_json) as ActorIdentity),
    proposedAt: row.proposed_at,
    decidedAt: row.decided_at,
    provenance: JSON.parse(row.provenance_json) as readonly SessionProvenanceV1[],
    workspaceRevision: Number(row.workspace_revision),
    chosen: options
      .filter((option) => option.kind === "chosen")
      .map((option) => ({
        id: option.option_id,
        text: option.text,
        ...(option.rationale ? { rationale: option.rationale } : {}),
      })),
    rejected: options
      .filter((option) => option.kind === "rejected")
      .map((option) => ({
        id: option.option_id,
        text: option.text,
        whyNot: option.rationale!,
      })),
    claims: claims.map((claim) => ({
      id: claim.claim_id,
      text: claim.text,
      loadBearing: Boolean(claim.load_bearing),
      fulfillment: claim.fulfillment,
    })),
    judgmentConsents: consents,
    ...reviewState,
    relations,
    ...(amendments.length ? { amendments } : {}),
    ...(pins.length ? { contentPins: pins } : {}),
    body,
    ...(withReview
      ? {
          listReview:
            row.review_summary_json === null ? null : (JSON.parse(row.review_summary_json) as DecisionListReview),
        }
      : {}),
    ...(row.materialization_state === null ? {} : { materializationState: row.materialization_state }),
    capabilities: decisionCapabilities(state),
    claimsOpen: decisionClaimsOpen(state),
  } as DecisionProjectionRow;
}

/**
 * Decision list with one batched row read: the unparameterized filters keep returning every match
 * (the GUI board and decision readiness read the whole corpus); an explicit limit/cursor pages over
 * the same compareDecisionIds order. The cursor carries the last returned decisionId, so a row
 * deleted between pages cannot drop or duplicate its neighbours.
 */
export function listDecisionRowsPage(
  db: DatabaseSync,
  filters: DecisionListFilters,
  selection: "summary",
  readBlob?: EventStreamPort["readContentBlob"],
): { readonly rows: readonly DecisionListSummaryRow[]; readonly page?: ProjectionPage };
export function listDecisionRowsPage(
  db: DatabaseSync,
  filters: DecisionListFilters,
  selection?: "review",
  readBlob?: EventStreamPort["readContentBlob"],
): { readonly rows: readonly DecisionProjectionRow[]; readonly page?: ProjectionPage };
export function listDecisionRowsPage(
  db: DatabaseSync,
  filters: DecisionListFilters,
  selection?: "summary" | "review",
  readBlob?: EventStreamPort["readContentBlob"],
): { readonly rows: readonly DecisionListSummaryRow[]; readonly page?: ProjectionPage } {
  const where: string[] = [],
    values: (string | number)[] = [];
  if (filters.search?.trim()) {
    where.push("decision_id IN (SELECT decision_id FROM decision_fts WHERE decision_fts MATCH ?)");
    values.push(ftsQuery(filters.search));
  }
  if (filters.state) {
    where.push("state=?");
    values.push(filters.state);
  }
  if (filters.decisionClass) {
    where.push("decision_class=?");
    values.push(filters.decisionClass);
  }
  if (filters.module) {
    where.push("EXISTS (SELECT 1 FROM json_each(decision.applies_json, '$.modules') WHERE value=?)");
    values.push(filters.module);
  }
  if (filters.modulePrefixes !== undefined) {
    where.push(
      "decision_id IN (SELECT decision_id FROM decision_applies_module WHERE module_prefix IN (SELECT value FROM json_each(?)))",
    );
    values.push(JSON.stringify(filters.modulePrefixes));
  }
  if (filters.productLine) {
    where.push("EXISTS (SELECT 1 FROM json_each(decision.applies_json, '$.productLines') WHERE value=?)");
    values.push(filters.productLine);
  }
  return listDecisionRowsPageFromIndex(db, filters, where, values, selection, readBlob);
}

function listDecisionRowsPageFromIndex(
  db: DatabaseSync,
  filters: DecisionListFilters,
  where: readonly string[],
  values: readonly (string | number)[],
  selection: "summary" | "review" | undefined,
  readBlob?: EventStreamPort["readContentBlob"],
): { readonly rows: readonly DecisionListSummaryRow[]; readonly page?: ProjectionPage } {
  const paged = filters.limit !== undefined || filters.cursor !== undefined,
    pageLimit =
      filters.limit === undefined ? (paged ? DEFAULT_DECISION_LIST_PAGE_SIZE : null) : checkedPageLimit(filters.limit),
    sqlLimit = pageLimit === null ? -1 : pageLimit + 1,
    cursorId = filters.cursor === undefined ? undefined : decodePageCursor(filters.cursor, 1)[0]!,
    cursorLegacyNumber = cursorId === undefined ? null : decisionLegacyNumber(cursorId),
    cursorSortKey = cursorId === undefined ? "" : decisionIdSortKey(cursorId),
    legacyWhere = ["legacy_number IS NOT NULL", ...where],
    legacyValues: (string | number)[] = [...values];

  if (filters.legacyId) {
    const match =
      /* @gate-identity state-store/task.source.storage.src.projection.decision-projection-reads.sqlite-database */ /^E([1-9][0-9]*)$/u.exec(
        filters.legacyId,
      );
    if (match && decisionLegacyId(`dec_${filters.legacyId}`) === filters.legacyId) {
      legacyWhere.push("legacy_number = ?");
      legacyValues.push(Number(match[1]));
    } else legacyWhere.push("0");
  }
  if (filters.legacyRange !== undefined) {
    legacyWhere.push("legacy_number BETWEEN ? AND ?");
    legacyValues.push(filters.legacyRange.start, filters.legacyRange.end);
  }

  if (cursorId !== undefined && cursorLegacyNumber === null) legacyWhere.push("0");
  const cursorBoundary: readonly [number, string, string] =
      cursorId === undefined
        ? [0, "", ""]
        : cursorLegacyNumber === null
          ? [0, "", ""]
          : [cursorLegacyNumber, cursorSortKey, cursorId],
    legacyBranch = [
      "SELECT * FROM (SELECT decision_id, legacy_number, decision_sort_key, decision_id AS tie FROM decision",
      `WHERE ${[...legacyWhere, "(legacy_number, decision_sort_key, decision_id) > (?, ?, ?)"].join(" AND ")}`,
      "ORDER BY legacy_number, decision_sort_key, decision_id LIMIT ?)",
    ].join(" ");
  legacyValues.push(...cursorBoundary, sqlLimit);

  const branches = [legacyBranch],
    queryValues: (string | number)[] = [...legacyValues];
  if (!filters.legacyId && filters.legacyRange === undefined) {
    const plainWhere = ["legacy_number IS NULL", ...where, "(decision_sort_key, decision_id) > (?, ?)"],
      plainCursor = cursorLegacyNumber === null && cursorId !== undefined ? cursorId : "",
      plainBoundary = cursorLegacyNumber === null && cursorId !== undefined ? cursorSortKey : "";
    branches.push(
      [
        "SELECT * FROM (SELECT decision_id, NULL AS legacy_number, decision_sort_key, decision_id AS tie FROM decision",
        `WHERE ${plainWhere.join(" AND ")}`,
        "ORDER BY decision_sort_key, decision_id LIMIT ?)",
      ].join(" "),
    );
    queryValues.push(...values, plainBoundary, plainCursor, sqlLimit);
  }

  const pageSql = [
      "SELECT decision_id FROM (",
      branches.join(" UNION ALL "),
      ") ORDER BY legacy_number IS NULL, legacy_number, decision_sort_key, tie LIMIT ?",
    ].join(" "),
    args = [...queryValues, sqlLimit],
    raw =
      selection === "summary"
        ? readDecisionSummaries(db, pageSql, args)
        : readDecisionCollection(
            db,
            `SELECT row_number() OVER () AS request_order, decision_id FROM (${pageSql})`,
            args,
            selection !== "review" && filters.withBody === true,
            selection === "review",
            readBlob,
            selection === "review" || filters.withBody === true || filters.withRelations !== false,
          ),
    rows = pageLimit === null ? raw : raw.slice(0, pageLimit),
    last = rows.at(-1);
  return {
    rows,
    ...(pageLimit === null
      ? {}
      : {
          page: {
            limit: pageLimit,
            cursor: filters.cursor ?? null,
            nextCursor: raw.length > pageLimit && last ? encodePageCursor([last.decisionId]) : null,
          },
        }),
  };
}

function readDecisionSummaries(db: DatabaseSync, pageSql: string, args: readonly (string | number)[]) {
  return queryRows<{
    readonly decision_id: string;
    readonly state: DecisionListSummaryRow["state"];
    readonly title: string;
    readonly question: string;
    readonly risk_tier: DecisionListSummaryRow["riskTier"];
    readonly urgency: DecisionListSummaryRow["urgency"];
    readonly proposed_at: string;
    readonly workspace_revision: number;
    readonly list_options_json: string;
  }>(
    db,
    `SELECT d.decision_id,d.state,d.title,d.question,d.risk_tier,d.urgency,d.proposed_at,d.workspace_revision,d.list_options_json
     FROM (${pageSql}) selected CROSS JOIN decision d ON d.decision_id=selected.decision_id
     ORDER BY d.legacy_number IS NULL, d.legacy_number, d.decision_sort_key, d.decision_id`,
    ...args,
  ).map((row): DecisionListSummaryRow => {
    const id = row.decision_id,
      legacyId = decisionLegacyId(id);
    return {
      decisionId: id,
      ...(legacyId ? { legacyId } : {}),
      path: `decisions/decision-${id}/decision.md`,
      state: row.state,
      title: row.title,
      question: row.question,
      riskTier: row.risk_tier,
      urgency: row.urgency,
      proposedAt: row.proposed_at,
      workspaceRevision: Number(row.workspace_revision),
      ...(JSON.parse(row.list_options_json) as Pick<DecisionListSummaryRow, "chosen" | "rejected">),
    };
  });
}

export function listDecisionAgendaRowsPage(
  db: DatabaseSync,
  query: DecisionPageQuery,
): {
  readonly rows: readonly DecisionAgendaProjectionRow[];
  readonly page: ProjectionPage;
} {
  const values: (string | number)[] = [query.state],
    where = ["state = ?"];
  if (query.cursor !== undefined) {
    const [decisionId] = decodePageCursor(query.cursor, 1);
    where.push("decision_id > ?");
    values.push(decisionId!);
  }
  const limit = query.limit === undefined ? 100 : checkedPageLimit(query.limit);
  values.push(limit + 1);
  const raw = queryRows<{
      readonly decision_id: string;
      readonly title: string;
      readonly risk_tier: DecisionAgendaProjectionRow["riskTier"];
      readonly urgency: DecisionAgendaProjectionRow["urgency"];
      readonly proposed_at: string;
    }>(
      db,
      [
        "SELECT decision_id, title, risk_tier, urgency, proposed_at FROM decision",
        `WHERE ${where.join(" AND ")}`,
        "ORDER BY decision_id LIMIT ?",
      ].join(" "),
      ...values,
    ),
    visible = raw.slice(0, limit),
    rows = visible.map((row) => ({
      decisionId: row.decision_id,
      title: row.title,
      riskTier: row.risk_tier,
      urgency: row.urgency,
      proposedAt: row.proposed_at,
    })),
    last = visible.at(-1);
  return {
    rows,
    page: {
      limit,
      cursor: query.cursor ?? null,
      nextCursor: raw.length > limit && last ? encodePageCursor([last.decision_id]) : null,
    },
  };
}

export function decisionLegacyNumber(decisionId: string): number | null {
  const legacyId = decisionLegacyId(decisionId);
  return legacyId === undefined ? null : Number(legacyId.slice(1));
}

export function compareDecisionIds(left: string, right: string): number {
  const a = decisionLegacyNumber(left),
    b = decisionLegacyNumber(right);
  return a !== null && b !== null && a !== b
    ? a - b
    : a !== null && b === null
      ? -1
      : a === null && b !== null
        ? 1
        : left.localeCompare(right);
}

/** Non-fact-owned relation edges targeting one Decision or its option/claim anchors. */
export function readDecisionIncomingRelationRows(
  db: DatabaseSync,
  decisionId: string,
): ReturnType<typeof readDecisionGraphRows>["edges"] {
  return readRelationProjectionRowsTargetingEntity(db, `decision/${decisionId}`).filter(
    (edge) => !edge.ownerRef.startsWith("fact/"),
  );
}

export function readDecisionGraphRows(
  db: DatabaseSync,
  basisRevision: number,
): {
  readonly edges: readonly DecisionRelationEdgeRow[];
  readonly decisionAnchors: readonly DecisionAnchorRow[];
  readonly coverageRows: readonly DecisionCoverageRow[];
} {
  const edges = readRelationProjectionRows(db).filter((edge) => !edge.ownerRef.startsWith("fact/")),
    anchors = decisionAnchorIndex(db),
    decisionAnchors = queryRows<{ readonly decision_id: string }>(
      db,
      "SELECT decision_id FROM decision ORDER BY decision_id",
    ).map((r) => ({
      decisionId: r.decision_id,
      decisionRef: `decision/${r.decision_id}`,
      anchorRefs: anchors.get(r.decision_id) ?? [`decision/${r.decision_id}`],
      sourcePath: `event:decision/${r.decision_id}`,
    }));
  return {
    edges,
    decisionAnchors,
    coverageRows: decisionCoverage(
      db,
      decisionAnchors.map(({ decisionId }) => decisionId),
      basisRevision,
    ),
  };
}

export function decisionAnchorIndex(db: DatabaseSync): ReadonlyMap<string, readonly string[]> {
  const map = new Map<string, string[]>();
  for (const row of queryRows<{ readonly decision_id: string }>(db, "SELECT decision_id FROM decision"))
    map.set(row.decision_id, [`decision/${row.decision_id}`]);
  for (const sql of [
    "SELECT decision_id, option_id AS anchor FROM decision_option",
    "SELECT decision_id, claim_id AS anchor FROM decision_claim",
  ])
    for (const row of queryRows<{ readonly decision_id: string; readonly anchor: string }>(db, sql))
      map.get(row.decision_id)?.push(`decision/${row.decision_id}/${row.anchor}`);
  for (const refs of map.values()) refs.sort();
  return map;
}

export function readDecisionDocumentState(db: DatabaseSync, decisionId: string): DecisionDocumentState | null {
  const row = readDecisionRow(db, decisionId, false);
  if (!row) return null;
  const { body: _body, ...decision } = row;
  return decision;
}
