import {
  ENTITY_ACTION_EXPLANATION_SCHEMA,
  squadActionUsage,
  type ActorIdentity,
  type AuthorizationDecision,
  type BaseEntity,
  type EntityActionContract,
  type EntityActionCriterionExplanationV1,
  type EntityActionExplanationSetV1,
  type EntityActionExplanationV1,
  type EntityRef,
  type SquadDeclarationV1,
} from "@harness-anything/kernel";
import {
  actionCatalog,
  actionDescriptor,
  catalogActionRow,
  checkedActionExplanation,
  uniqueNextActions,
} from "./action-explanation-common.ts";

export interface SquadActionExplanationAuthorizationInput {
  readonly action: EntityActionContract;
  readonly target: EntityRef;
  readonly evaluatedAtCut: string;
}

export interface SquadActionExplanationServiceDependencies {
  readonly actor: ActorIdentity;
  readonly authorize: (input: SquadActionExplanationAuthorizationInput) => AuthorizationDecision;
}

export interface SquadActionExplanationObjectInput {
  readonly entity: BaseEntity<"squad">;
  readonly declaration: SquadDeclarationV1;
  readonly installedAgentIds: ReadonlySet<string>;
  readonly evaluatedAtCut: string;
}

export interface SquadActionExplanationService {
  readonly catalog: () => EntityActionExplanationSetV1;
  readonly object: (input: SquadActionExplanationObjectInput) => EntityActionExplanationSetV1;
}

export function makeSquadActionExplanationService(
  dependencies: SquadActionExplanationServiceDependencies,
): SquadActionExplanationService {
  const catalog = actionCatalog("squad");
  return Object.freeze({
    catalog: () =>
      checkedActionExplanation(
        {
          schema: ENTITY_ACTION_EXPLANATION_SCHEMA.id,
          mode: "catalog",
          subjects: [
            {
              kind: "squad",
              ref: null,
              revision: null,
              actions: catalog.actions.map((action) =>
                catalogActionRow("squad", catalog.ref, action, squadActionUsage),
              ),
              failure: null,
            },
          ],
          evaluatedAtCut: null,
        },
        "Squad",
      ),
    object: (input: SquadActionExplanationObjectInput) => {
      if (input.declaration.id !== input.entity.id)
        throw new Error("Squad Action explanation declaration and BaseEntity witness identities must match.");
      const target = input.entity.ref as EntityRef;
      return checkedActionExplanation(
        {
          schema: ENTITY_ACTION_EXPLANATION_SCHEMA.id,
          mode: "object",
          subjects: [
            {
              kind: "squad",
              ref: target,
              revision: input.entity.revision,
              actions: catalog.actions.map((action) =>
                squadObjectRow(catalog.ref, action, input, target, dependencies),
              ),
              failure: null,
            },
          ],
          evaluatedAtCut: input.evaluatedAtCut,
        },
        "Squad",
      );
    },
  });
}

function squadObjectRow(
  catalogRef: string,
  action: EntityActionContract,
  input: SquadActionExplanationObjectInput,
  target: EntityRef,
  dependencies: SquadActionExplanationServiceDependencies,
): EntityActionExplanationV1 {
  const members = [input.declaration.leader, ...input.declaration.workers],
    missingMembers = [...new Set(members.filter((id) => !input.installedAgentIds.has(id)))],
    criteria = Object.freeze(
      action.criteria.map((criterion): EntityActionCriterionExplanationV1 => {
        const evaluation = evaluateCriterion(action, criterion.ref, input, missingMembers);
        return Object.freeze({ ...criterion, ...evaluation });
      }),
    ),
    unmetCriteria = Object.freeze(
      criteria
        .filter(({ status }) => status === "unmet")
        .map(({ ref, failureCode, explain }) => Object.freeze({ ref, failureCode, explain })),
    ),
    authorizationDecision = dependencies.authorize({ action, target, evaluatedAtCut: input.evaluatedAtCut }),
    nextActions = uniqueNextActions([
      ...criteria.flatMap(({ status, nextActions: next }) => (status === "met" ? [] : next)),
      ...(authorizationDecision.outcome === "denied" ? authorizationDecision.nextActions : []),
    ]);
  if (
    authorizationDecision.subject !== target ||
    authorizationDecision.evaluatedAtCut !== input.evaluatedAtCut ||
    authorizationDecision.actor.principal.personId !== dependencies.actor.principal.personId ||
    authorizationDecision.actor.executor?.id !== dependencies.actor.executor?.id
  )
    throw new Error("Squad Action authorization decision does not match the actor, target, and canonical cut.");
  return Object.freeze({
    action: actionDescriptor("squad", catalogRef, action, squadActionUsage),
    target: Object.freeze({ ref: target, revision: input.entity.revision }),
    available: authorizationDecision.outcome === "allowed" && unmetCriteria.length === 0,
    criteria,
    unmetCriteria,
    authorizationDecision,
    nextActions,
    evaluatedAtCut: input.evaluatedAtCut,
  });
}

function evaluateCriterion(
  action: EntityActionContract,
  criterionRef: string,
  input: SquadActionExplanationObjectInput,
  missingMembers: readonly string[],
): Pick<EntityActionCriterionExplanationV1, "status" | "nextActions"> {
  if (criterionRef === "entity-pin/target") return { status: "met", nextActions: [] };
  if (criterionRef === "squad/entity-present" || criterionRef === "squad/declaration-schema")
    return { status: "met", nextActions: [] };
  if (criterionRef === "squad/roster-ready")
    return input.declaration.roster.trim()
      ? { status: "met", nextActions: [] }
      : { status: "unmet", nextActions: [`Author the roster for squad/${input.declaration.id}, then reinstall it.`] };
  if (criterionRef === "squad/member-declarations")
    return missingMembers.length === 0
      ? { status: "met", nextActions: [] }
      : {
          status: "unmet",
          nextActions: missingMembers.map(
            (id) => `Install agent/${id}, then retry ${squadActionUsage(action, input.entity.id)}.`,
          ),
        };
  if (criterionRef === "squad/entity-revision")
    return {
      status: "invocation-required",
      nextActions: [`Use expectedVersion ${input.entity.revision} when replacing squad/${input.entity.id}.`],
    };
  if (criterionRef === "assignment/entity-revision")
    return {
      status: "invocation-required",
      nextActions: [`Use expectedVersion ${input.entity.revision} when assigning squad/${input.entity.id}.`],
    };
  if (criterionRef === "squad/run-id" || criterionRef === "squad/run-present")
    return {
      status: "invocation-required",
      nextActions: ["Supply a historical squad run handle to evaluate this predicate."],
    };
  throw new Error(`Squad Action ${action.id} criterion ${criterionRef} has no capability classification.`);
}
