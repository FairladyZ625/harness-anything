import type * as ProjectionStatus from "@harness-anything/kernel/internal/domain/task-read-set.ts";
import { consumeKnownError } from "@harness-anything/kernel";
import {
  compileDecisionWrite,
  decisionMachineDigest,
  deriveRelationId,
  readFrontmatter,
  readScalar,
  stableStringify,
  timestamp,
  type AuthorizationDecision,
  type DecisionAmendableSnapshot,
  type DecisionListFilters,
  type DecisionProjectionRow,
  type EntityUpsertBundle,
  type TaskProjection,
  type WriteReceiptDraft as WriteReceipt,
} from "@harness-anything/kernel";
import type { makeDecisionService } from "../decision-service.ts";
import type { CommandAction, CommandBinding } from "./command-ports.ts";
import { preparedEntityReport, previewReceipt } from "./entity-action-catalog-receipts.ts";
import { reject } from "./entity-action-write-helpers.ts";

interface DecisionReadService {
  readonly show: (selector: string) => {
    readonly status: ProjectionStatus.ReadSetProjectionCut["status"];
    readonly watermark: number;
    readonly sourceRevision: number;
    readonly decision: DecisionProjectionRow;
  };
  readonly list: (filters: DecisionListFilters) => {
    readonly status: ProjectionStatus.ReadSetProjectionCut["status"];
    readonly watermark: number;
    readonly sourceRevision: number;
    readonly decisions: readonly DecisionProjectionRow[];
  };
}

export function prepareDecisionAmend(
  action: Readonly<Record<string, unknown>>,
  current: DecisionProjectionRow,
): Readonly<Record<string, unknown>> {
  let title = current.title,
    decisionClass = current.decisionClass,
    appliesTo = current.appliesTo,
    chosen: DecisionProjectionRow["chosen"] = [...current.chosen],
    rejected: DecisionProjectionRow["rejected"] = [...current.rejected],
    claims: DecisionProjectionRow["claims"] = current.claims.map((claim) => ({ ...claim }));
  const reason = requiredDecisionText(action.reason, "reason");
  if (Array.from(reason).length > 199) fail("Decision amendment reason must be 1..199 characters.");
  if (typeof action.title === "string") title = action.title;
  const sets = stringArray(action.sets, "sets");
  if (typeof action.title === "string" && sets.some((entry) => entry.startsWith("title:")))
    fail("Specify title with either --title or --set, not both.");
  for (const patch of sets) {
    const parsed = splitPatch(patch);
    if (parsed.field === "title") {
      title = parsed.value;
      continue;
    }
    if (parsed.field === "applies_to" || parsed.field === "appliesTo") {
      const scope = jsonObject(parsed.value);
      appliesTo = {
        modules: scopeStrings(scope.modules, "appliesTo.modules"),
        productLines: scopeStrings(scope.productLines, "appliesTo.productLines"),
        ...(scope.actions === undefined ? {} : { actions: scopeStrings(scope.actions, "appliesTo.actions") }),
      };
      if (Object.keys(scope).some((key) => !["modules", "productLines", "actions"].includes(key)))
        fail("appliesTo must carry modules, productLines, and optional actions.");
      continue;
    }
    if (parsed.field === "chosen") {
      chosen = replaceChosen(parsed.value);
      continue;
    }
    if (parsed.field === "rejected") {
      rejected = replaceRejected(parsed.value);
      continue;
    }
    if (parsed.field === "claims") {
      claims = replaceClaims(parsed.value, claims);
      continue;
    }
    fail(`replace is not supported for Decision field: ${parsed.field}`);
  }
  if (action.standingPolicy === true) decisionClass = "standing_policy";
  for (const patch of stringArray(action.appends, "appends")) {
    const { field, value } = splitPatch(patch),
      row = jsonObject(value);
    if (field === "chosen") {
      const id =
          optionalId(row.id) ??
          nextId(
            "CH",
            chosen.map(({ id: valueId }) => valueId),
          ),
        text = requiredDecisionText(row.text, "chosen.text");
      chosen = [
        ...chosen,
        {
          id,
          text,
          ...(typeof row.rationale === "string" && row.rationale.trim() ? { rationale: row.rationale } : {}),
        },
      ];
      continue;
    }
    if (field === "rejected") {
      const id =
          optionalId(row.id) ??
          nextId(
            "RJ",
            rejected.map(({ id: valueId }) => valueId),
          ),
        text = requiredDecisionText(row.text, "rejected.text"),
        whyNot = requiredDecisionText(row.whyNot ?? row.why_not, "rejected.whyNot");
      rejected = [...rejected, { id, text, whyNot }];
      continue;
    }
    if (field === "claims") {
      const id =
          optionalId(row.id) ??
          nextId(
            "C",
            claims.map(({ id: valueId }) => valueId),
          ),
        text = requiredDecisionText(row.text, "claims.text"),
        loadBearing =
          typeof row.loadBearing === "boolean"
            ? row.loadBearing
            : typeof row.load_bearing === "boolean"
              ? row.load_bearing
              : true;
      claims = [...claims, { id, text, loadBearing, fulfillment: null }];
      continue;
    }
    fail(`append is not supported for Decision field: ${field}`);
  }
  if (action.loadBearing && typeof action.loadBearing === "object" && !Array.isArray(action.loadBearing)) {
    const patch = action.loadBearing as Readonly<Record<string, unknown>>,
      claimId = requiredDecisionText(patch.claimId, "loadBearing.claimId");
    let found = false;
    claims = claims.map((claim) =>
      claim.id === claimId ? ((found = true), { ...claim, loadBearing: patch.value === true }) : claim,
    );
    if (!found) fail(`Claim ${claimId} does not exist.`);
  }
  for (const value of decisionArray(action.fulfillments, "fulfillments")) {
    const fulfillment = jsonObjectValue(value, "fulfillment"),
      claimId = requiredDecisionText(fulfillment.claimId, "fulfillment.claimId"),
      mode = fulfillment.mode;
    if (!["evidenced", "delivered", "standing_policy"].includes(String(mode)))
      fail(`Fulfillment mode for ${claimId} is invalid.`);
    let found = false;
    claims = claims.map((claim) => {
      if (claim.id !== claimId) return claim;
      found = true;
      if (claim.fulfillment !== null) fail(`Claim ${claimId} already has a fulfillment.`);
      return { ...claim, fulfillment: mode as "evidenced" | "delivered" | "standing_policy" };
    });
    if (!found) fail(`Claim ${claimId} does not exist.`);
  }
  const ids = [...chosen, ...rejected, ...claims].map(({ id }) => id);
  if (new Set(ids).size !== ids.length) fail("Chosen, rejected, and claim ids must be unique across the Decision.");
  const previous: DecisionAmendableSnapshot = {
      appliesTo: current.appliesTo,
      title: current.title,
      decisionClass: current.decisionClass,
      chosen: current.chosen,
      rejected: current.rejected,
      claims: current.claims,
    },
    next: DecisionAmendableSnapshot = { title, decisionClass, appliesTo, chosen, rejected, claims },
    fields = [
      title !== current.title ? "title" : null,
      decisionClass !== current.decisionClass ? "decisionClass" : null,
      stableStringify(appliesTo) !== stableStringify(current.appliesTo) ? "appliesTo" : null,
      JSON.stringify(chosen) !== JSON.stringify(current.chosen) ? "chosen" : null,
      JSON.stringify(rejected) !== JSON.stringify(current.rejected) ? "rejected" : null,
      JSON.stringify(claims) !== JSON.stringify(current.claims) ? "claims" : null,
      typeof action.body === "string" && action.body !== (current.body?.body ?? "") ? "body" : null,
    ].filter((field): field is string => field !== null);
  if (!fields.length) fail("Decision amend produced no effective machine-field or prose change.");
  const { body: amendedBody, ...withoutBody } = action;
  return {
    ...withoutBody,
    ...(fields.includes("body") && typeof amendedBody === "string" ? { body: amendedBody } : {}),
    previous,
    next,
    fields,
  };
}

export function validateDecisionPackages(
  action: Readonly<Record<string, unknown>>,
  service: DecisionReadService,
  projection: TaskProjection,
) {
  const selection = typeof action.decisionId === "string" ? service.show(action.decisionId) : service.list({}),
    decisions = "decision" in selection ? [selection.decision] : selection.decisions,
    // Only a decision's own edges enter its digest: one decision reads its own, the full check reads all.
    relations = projection.readRelationQuery(
      "decision" in selection ? { ownerRef: `decision/${selection.decision.decisionId}` } : {},
    ),
    rows = decisions.map((decision) => validateOne(decision, projection, relations.rows));
  return {
    status: selection.status,
    watermark: Math.min(selection.watermark, relations.watermark),
    sourceRevision: Math.max(selection.sourceRevision, relations.sourceRevision),
    rows,
    report: {
      schema: "decision-validation-report/v1",
      checkedDecisionCount: rows.length,
      validDecisionCount: rows.filter(({ valid }) => valid).length,
      warningCount: rows.reduce((sum, row) => sum + row.warnings.length, 0),
      errorCount: rows.reduce((sum, row) => sum + row.errors.length, 0),
      readOnly: true,
    },
  };
}

function validateOne(
  decision: DecisionProjectionRow,
  projection: TaskProjection,
  edges: ReturnType<TaskProjection["readRelationQuery"]>["rows"],
) {
  const errors: string[] = [],
    warnings: string[] = [],
    document =
      projection.readDocument(decision.path).document ?? projection.readDocumentHistory?.(decision.path).document,
    relations = edges
      .filter((edge) => edge.ownerRef === `decision/${decision.decisionId}`)
      .map((edge) => ({
        relation_id: edge.relationId,
        source: edge.sourceRef,
        target: edge.targetRef,
        type: edge.relationType,
        strength: edge.strength,
        direction: edge.direction,
        origin: edge.origin,
        rationale: edge.rationale,
        state: edge.state,
      }));
  if (!document) errors.push("decision package document is missing");
  let frontmatter: string | null = null;
  try {
    frontmatter = document ? readFrontmatter(document.body) : null;
  } catch (error) {
    consumeKnownError(error);
    errors.push("decision frontmatter is malformed");
  }
  if (!frontmatter) errors.push("decision frontmatter is missing");
  else {
    if (readScalar(frontmatter, "schema") !== "decision-package/v1") errors.push("schema must be decision-package/v1");
    if (readScalar(frontmatter, "decision_id") !== decision.decisionId)
      errors.push("decision_id does not match the package identity");
    for (const [field, expected] of [
      ["state", decision.state],
      ["title", decision.title],
      ["decisionClass", decision.decisionClass],
    ] as const)
      if (unquoteDecisionScalar(readScalar(frontmatter, field)) !== expected)
        errors.push(`${field} does not match the live projection`);
    for (const [field, expected] of [
      ["applies_to", decision.appliesTo],
      ["chosen", decision.chosen],
      ["rejected", decision.rejected],
      ["claims", decision.claims],
    ] as const)
      if (!jsonEqual(readScalar(frontmatter, field), expected))
        errors.push(`${field} does not match the live projection`);
    if (decision.amendments && !jsonEqual(readScalar(frontmatter, "amendments"), decision.amendments))
      errors.push("amendment chain does not match the live projection");
    if (decision.contentPins && !jsonEqual(readScalar(frontmatter, "contentPins"), decision.contentPins))
      errors.push("content pin chain does not match the live projection");
  }
  for (const relation of relations)
    if (relation.relation_id !== deriveRelationId(relation))
      errors.push(`relation ${relation.relation_id} is not deterministic`);
  const { body: _body, readiness: _readiness, ...state } = decision,
    digest = decisionMachineDigest({ ...state, relations }),
    latestPin = decision.contentPins?.at(-1);
  if (!latestPin && decision.state !== "proposed")
    warnings.push("terminal Decision has no content pin (legacy v1 event)");
  if (latestPin && latestPin.digest !== digest)
    warnings.push("latest content pin is stale; run decision repin with migration evidence");
  return {
    decisionId: decision.decisionId,
    path: decision.path,
    state: decision.state,
    valid: errors.length === 0,
    errors,
    warnings,
    latestDigest: digest,
    latestPinId: latestPin?.pinId ?? null,
  };
}
function splitPatch(value: string): { readonly field: string; readonly value: string } {
  const at = value.indexOf(":");
  if (at < 1 || !value.slice(at + 1).trim()) fail("Decision amend patch must be <field>:<value>.");
  return { field: value.slice(0, at).trim(), value: value.slice(at + 1).trim() };
}
function nextId(prefix: "CH" | "RJ" | "C", ids: readonly string[]): string {
  for (let index = 1; ; index += 1) {
    const candidate = `${prefix}${index}`;
    if (!ids.includes(candidate)) return candidate;
  }
}
function optionalId(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}
function jsonObject(value: string): Readonly<Record<string, unknown>>;
function jsonObject(value: string, expected: "array", field: string): readonly unknown[];
function jsonObject(
  value: string,
  expected: "array" | "object" = "object",
  field = "append",
): Readonly<Record<string, unknown>> | readonly unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    consumeKnownError(error);
    fail(
      expected === "array"
        ? `Decision replace value for ${field} must be a JSON array.`
        : "Decision append value must be a JSON object.",
    );
  }
  return expected === "array" ? decisionArray(parsed, field) : jsonObjectValue(parsed, field);
}
function jsonArray(value: string, field: string): readonly unknown[] {
  return jsonObject(value, "array", field);
}
function replaceChosen(value: string): DecisionProjectionRow["chosen"] {
  return jsonArray(value, "chosen").map((entry, index) => {
    const row = jsonObjectValue(entry, `chosen[${index}]`),
      id = requiredOptionId(row.id, "CH", `chosen[${index}].id`),
      text = requiredDecisionText(row.text, `chosen[${index}].text`);
    return {
      id,
      text,
      ...(typeof row.rationale === "string" && row.rationale.trim() ? { rationale: row.rationale } : {}),
    };
  });
}
function replaceRejected(value: string): DecisionProjectionRow["rejected"] {
  return jsonArray(value, "rejected").map((entry, index) => {
    const row = jsonObjectValue(entry, `rejected[${index}]`);
    return {
      id: requiredOptionId(row.id, "RJ", `rejected[${index}].id`),
      text: requiredDecisionText(row.text, `rejected[${index}].text`),
      whyNot: requiredDecisionText(row.whyNot ?? row.why_not, `rejected[${index}].whyNot`),
    };
  });
}
function replaceClaims(value: string, current: DecisionProjectionRow["claims"]): DecisionProjectionRow["claims"] {
  const previous = new Map(current.map((claim) => [claim.id, claim]));
  return jsonArray(value, "claims").map((entry, index) => {
    const row = jsonObjectValue(entry, `claims[${index}]`),
      id = requiredOptionId(row.id, "C", `claims[${index}].id`),
      prior = previous.get(id),
      text = requiredDecisionText(row.text, `claims[${index}].text`);
    if (typeof row.loadBearing !== "boolean") fail(`claims[${index}].loadBearing must be a boolean.`);
    return {
      id,
      text,
      loadBearing: row.loadBearing,
      fulfillment: prior?.text === text ? prior.fulfillment : null,
    };
  });
}
function requiredOptionId(value: unknown, prefix: "CH" | "RJ" | "C", field: string): string {
  const id = requiredDecisionText(value, field);
  if (!new RegExp(`^${prefix}[A-Za-z0-9_-]+$`, "u").test(id)) fail(`${field} must use the ${prefix} id prefix.`);
  return id;
}
function jsonObjectValue(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Readonly<Record<string, unknown>>;
  fail(`${field} must be an object.`);
}
function stringArray(value: unknown, field: string): readonly string[] {
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value;
  fail(`${field} must be an array of strings.`);
}
function decisionArray(value: unknown, field: string): readonly unknown[] {
  if (Array.isArray(value)) return value;
  fail(`${field} must be an array.`);
}
function requiredDecisionText(value: unknown, field: string): string {
  if (typeof value === "string" && value.trim()) return value;
  fail(`${field} is required.`);
}
function jsonEqual(value: string, expected: unknown): boolean {
  try {
    return stableStringify(JSON.parse(value)) === stableStringify(expected);
  } catch (error) {
    consumeKnownError(error);
    return false;
  }
}
function unquoteDecisionScalar(value: string): string {
  try {
    const parsed = JSON.parse(value);
    return typeof parsed === "string" ? parsed : value;
  } catch (error) {
    consumeKnownError(error);
    return value;
  }
}
function fail(message: string): never {
  const error = new Error(message) as Error & { code: string };
  error.code = "invalid_command";
  throw error;
}

function scopeStrings(value: unknown, field: string): readonly string[] {
  const values = stringArray(value, field);
  if (values.some((entry) => !entry.trim()) || new Set(values).size !== values.length)
    fail(`${field} must contain unique non-empty strings.`);
  return values;
}

export function decisionApproval(
  action: Readonly<Record<string, unknown>>,
  binding: CommandBinding,
): Parameters<typeof compileDecisionWrite>[0]["approval"] {
  if (action.kind === "decision-amend") return undefined;
  if ([action.consentBy, action.consentAt, action.consentChannel].every((value) => value === undefined))
    return undefined;
  if (
    action.kind !== "decision-accept" &&
    action.kind !== "decision-reject" &&
    action.kind !== "decision-defer" &&
    action.kind !== "decision-override-review"
  )
    reject(
      "invalid_command",
      "Human consent is only valid for Decision acceptance, rejection, deferral, or review override.",
    );
  if (action.consentBy !== binding.actor.principal.personId)
    reject("actor_unauthorized", "Human consent must name the authenticated principal person.");
  if (
    typeof action.consentAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(action.consentAt) ||
    !Number.isFinite(Date.parse(action.consentAt)) ||
    !["chat", "cli", "gui"].includes(String(action.consentChannel))
  )
    reject("invalid_command", "Human consent requires an ISO UTC consentAt and a chat, cli, or gui consentChannel.");
  return {
    approvedBy: binding.actor.principal.personId,
    at: action.consentAt,
    channel: action.consentChannel as "chat" | "cli" | "gui",
  };
}

export function decisionAmendmentConsent(
  action: Readonly<Record<string, unknown>>,
  decision: ReturnType<ReturnType<typeof makeDecisionService>["show"]>["decision"],
  binding: CommandBinding,
) {
  const values = [action.consentBy, action.consentAt, action.consentChannel],
    supplied = values.some((value) => value !== undefined),
    required = decision.state === "in_effect";
  if (!supplied && !required) return undefined;
  if (values.some((value) => value === undefined))
    reject("invalid_command", "Decision amendment consent requires --consent-by, --consent-at, and --consent-channel.");
  if (
    action.consentBy !== binding.actor.principal.personId ||
    action.consentBy !== decision.proposer.principal.personId
  )
    reject("actor_unauthorized", "Decision amendment consent must come from the authenticated proposal owner.");
  if (
    typeof action.consentAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(action.consentAt) ||
    !timestamp(action.consentAt) ||
    !["chat", "cli", "gui"].includes(String(action.consentChannel))
  )
    reject(
      "invalid_command",
      "Decision amendment consent requires an ISO UTC consentAt and a chat, cli, or gui consentChannel.",
    );
  return {
    consentBy: action.consentBy,
    consentAt: action.consentAt,
    consentChannel: action.consentChannel as "chat" | "cli" | "gui",
    recordedBy: binding.actor,
  };
}

export function entityPreview(
  action: CommandAction,
  bundle: EntityUpsertBundle,
  revision: number,
  authorizationDecision: AuthorizationDecision,
): WriteReceipt {
  const claim = bundle.event.payload.declarationDocumentClaim;
  return {
    ...previewReceipt(
      bundle.event.opId,
      revision,
      JSON.stringify({
        report: preparedEntityReport(action),
        eventType: bundle.event.type,
        targetRevision: bundle.event.workspaceRevision,
        declaration: claim,
        writePlan: bundle.plan,
        dryRun: true,
      }),
      authorizationDecision,
    ),
    unmetCriteria: [],
    effects: [],
    updatedProjection: null,
    rejectionExplanation: null,
    nextActions: ["Remove --dry-run to publish this Agent declaration through the canonical event stream."],
  };
}
