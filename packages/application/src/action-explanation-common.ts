import {
  getEntityKindContract,
  validateEntityActionExplanationSet,
  type EntityActionContract,
  type EntityActionExplanationSetV1,
  type EntityActionExplanationV1,
} from "@harness-anything/kernel";

export function actionCatalog(kind: "task" | "squad" | "person") {
  const catalog = getEntityKindContract(kind)?.actionCatalog;
  if (!catalog) throw new Error(`The ${kind[0]!.toUpperCase()}${kind.slice(1)} Entity Action catalog is unavailable.`);
  return catalog;
}

export function actionDescriptor(
  kind: EntityActionExplanationV1["action"]["kind"],
  catalogRef: string,
  action: EntityActionContract,
  usage: (action: EntityActionContract) => string,
): EntityActionExplanationV1["action"] {
  return Object.freeze({
    kind,
    id: action.id,
    catalogRef,
    contractVersion: `${action.version.major}.${action.version.minor}`,
    explain: action.explain,
    syntax: Object.freeze({ usage: usage(action), inputs: action.input.fields }),
  });
}

export function catalogActionRow(
  kind: EntityActionExplanationV1["action"]["kind"],
  catalogRef: string,
  action: EntityActionContract,
  usage: (action: EntityActionContract) => string,
): EntityActionExplanationV1 {
  return Object.freeze({
    action: actionDescriptor(kind, catalogRef, action, usage),
    target: null,
    available: null,
    criteria: Object.freeze(
      action.criteria.map((criterion) =>
        Object.freeze({ ...criterion, status: "not-evaluated" as const, nextActions: Object.freeze([]) }),
      ),
    ),
    unmetCriteria: Object.freeze([]),
    authorizationDecision: null,
    nextActions: Object.freeze([]),
    evaluatedAtCut: null,
  });
}

export function checkedActionExplanation(
  value: EntityActionExplanationSetV1,
  subject: string,
): EntityActionExplanationSetV1 {
  const issues = validateEntityActionExplanationSet(value);
  if (issues.length > 0) throw new Error(`Invalid ${subject} Action explanation: ${issues.join("; ")}`);
  return Object.freeze(value);
}

export function uniqueNextActions(values: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(values)]);
}
