import {
  ENTITY_ACTION_EXPLANATION_SCHEMA,
  evaluatePersonActionCapability,
  personActionUsage,
  type ActorIdentity,
  type AuthorizationDecision,
  type BaseEntity,
  type EntityActionContract,
  type EntityActionCriterionExplanationV1,
  type EntityActionExplanationSetV1,
  type EntityActionExplanationV1,
  type EntityRef,
} from "@harness-anything/kernel";
import {
  actionCatalog,
  actionDescriptor,
  catalogActionRow,
  checkedActionExplanation,
  uniqueNextActions,
} from "./action-explanation-common.ts";

export interface PersonActionExplanationServiceDependencies {
  readonly actor: ActorIdentity;
  readonly authorize: (input: {
    readonly action: EntityActionContract;
    readonly target: EntityRef;
    readonly evaluatedAtCut: string;
  }) => AuthorizationDecision;
}

export function makePersonActionExplanationService(dependencies: PersonActionExplanationServiceDependencies) {
  const catalog = actionCatalog("person");
  return Object.freeze({
    catalog: (): EntityActionExplanationSetV1 =>
      checkedActionExplanation(
        {
          schema: ENTITY_ACTION_EXPLANATION_SCHEMA.id,
          mode: "catalog",
          subjects: [
            {
              kind: "person",
              ref: null,
              revision: null,
              actions: catalog.actions.map((action) =>
                catalogActionRow("person", catalog.ref, action, personActionUsage),
              ),
              failure: null,
            },
          ],
          evaluatedAtCut: null,
        },
        "Person",
      ),
    object: (input: {
      readonly entity: BaseEntity<"person">;
      readonly evaluatedAtCut: string;
      readonly evaluatedAt: string;
    }): EntityActionExplanationSetV1 => {
      const target = input.entity.ref as EntityRef;
      return checkedActionExplanation(
        {
          schema: ENTITY_ACTION_EXPLANATION_SCHEMA.id,
          mode: "object",
          subjects: [
            {
              kind: "person",
              ref: target,
              revision: input.entity.revision,
              actions: catalog.actions.map((action) =>
                personObjectRow(catalog.ref, action, input, target, dependencies),
              ),
              failure: null,
            },
          ],
          evaluatedAtCut: input.evaluatedAtCut,
        },
        "Person",
      );
    },
  });
}

function personObjectRow(
  catalogRef: string,
  action: EntityActionContract,
  input: {
    readonly entity: BaseEntity<"person">;
    readonly evaluatedAtCut: string;
    readonly evaluatedAt: string;
  },
  target: EntityRef,
  dependencies: PersonActionExplanationServiceDependencies,
): EntityActionExplanationV1 {
  const evaluated = new Map(
      evaluatePersonActionCapability({
        action,
        personId: input.entity.id,
        actorPersonId: dependencies.actor.principal.personId,
        evaluatedAt: input.evaluatedAt,
      }).map((criterion) => [criterion.criterionRef, criterion]),
    ),
    criteria = Object.freeze(
      action.criteria.map((criterion): EntityActionCriterionExplanationV1 => {
        const result = evaluated.get(criterion.ref);
        if (!result) throw new Error(`Person Action criterion ${criterion.ref} has no evaluation result.`);
        return Object.freeze({ ...criterion, status: result.status, nextActions: result.nextActions });
      }),
    ),
    unmetCriteria = Object.freeze(
      criteria
        .filter(({ status }) => status === "unmet")
        .map(({ ref, failureCode, explain }) => Object.freeze({ ref, failureCode, explain })),
    ),
    authorizationDecision = dependencies.authorize({ action, target, evaluatedAtCut: input.evaluatedAtCut }),
    nextActions = uniqueNextActions([
      ...criteria.flatMap((criterion) => (criterion.status === "met" ? [] : criterion.nextActions)),
      ...(authorizationDecision.outcome === "denied" ? authorizationDecision.nextActions : []),
    ]);
  if (
    authorizationDecision.subject !== target ||
    authorizationDecision.evaluatedAtCut !== input.evaluatedAtCut ||
    authorizationDecision.actor.principal.personId !== dependencies.actor.principal.personId ||
    authorizationDecision.actor.executor?.id !== dependencies.actor.executor?.id
  )
    throw new Error("Person Action authorization decision does not match the actor, target, and canonical cut.");
  return Object.freeze({
    action: actionDescriptor("person", catalogRef, action, personActionUsage),
    target: Object.freeze({ ref: target, revision: input.entity.revision }),
    available: authorizationDecision.outcome === "allowed" && unmetCriteria.length === 0,
    criteria,
    unmetCriteria,
    authorizationDecision,
    nextActions,
    evaluatedAtCut: input.evaluatedAtCut,
  });
}
