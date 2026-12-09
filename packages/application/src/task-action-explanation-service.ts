import {
  ENTITY_ACTION_EXPLANATION_SCHEMA,
  evaluateTaskActionCapability,
  type ActorIdentity,
  type AuthorizationDecision,
  type BaseEntity,
  type CloseoutGate,
  type CompletionReadinessContext,
  type EntityActionContract,
  type EntityActionCriterionExplanationV1,
  type EntityActionExplanationSetV1,
  type EntityActionExplanationV1,
  type EntityRef,
  type TaskLifecycleSnapshot,
} from "@harness-anything/kernel";
import {
  actionCatalog,
  actionDescriptor,
  catalogActionRow,
  checkedActionExplanation,
  uniqueNextActions,
} from "./action-explanation-common.ts";

export interface TaskActionExplanationAuthorizationInput {
  readonly action: EntityActionContract;
  readonly target: EntityRef;
  readonly evaluatedAtCut: string;
}

export interface TaskActionExplanationServiceDependencies {
  readonly actor: ActorIdentity;
  readonly authorize: (input: TaskActionExplanationAuthorizationInput) => AuthorizationDecision;
  /** Quotes the command the router accepts; the daemon supplies it from the protocol declarations. */
  readonly usage: (action: EntityActionContract) => string;
}

export interface TaskActionExplanationObjectInput {
  readonly entity: BaseEntity<"task">;
  readonly snapshot: TaskLifecycleSnapshot;
  readonly evaluatedAtCut: string;
  readonly closeoutGates?: Readonly<Record<CloseoutGate, boolean>>;
  readonly completionContext?: CompletionReadinessContext;
}

export interface TaskActionExplanationService {
  readonly catalog: () => EntityActionExplanationSetV1;
  readonly object: (input: TaskActionExplanationObjectInput) => EntityActionExplanationSetV1;
}

export function makeTaskActionExplanationService(
  dependencies: TaskActionExplanationServiceDependencies,
): TaskActionExplanationService {
  const catalog = actionCatalog("task");
  return Object.freeze({
    catalog: () =>
      checkedActionExplanation(
        {
          schema: ENTITY_ACTION_EXPLANATION_SCHEMA.id,
          mode: "catalog",
          subjects: [
            {
              kind: "task",
              ref: null,
              revision: null,
              actions: catalog.actions.map((action) =>
                catalogActionRow("task", catalog.ref, action, dependencies.usage),
              ),
              failure: null,
            },
          ],
          evaluatedAtCut: null,
        },
        "Task",
      ),
    object: (input: TaskActionExplanationObjectInput) => {
      const target = input.entity.ref as EntityRef;
      if (input.snapshot.task?.taskId !== input.entity.id || input.snapshot.revision !== input.entity.revision)
        throw new Error(
          "Task Action explanation requires one Task snapshot and BaseEntity witness at the same revision.",
        );
      return checkedActionExplanation(
        {
          schema: ENTITY_ACTION_EXPLANATION_SCHEMA.id,
          mode: "object",
          subjects: [
            {
              kind: "task",
              ref: target,
              revision: input.entity.revision,
              actions: catalog.actions.map((action) => objectRow(catalog.ref, action, input, target, dependencies)),
              failure: null,
            },
          ],
          evaluatedAtCut: input.evaluatedAtCut,
        },
        "Task",
      );
    },
  });
}

function objectRow(
  catalogRef: string,
  action: EntityActionContract,
  input: TaskActionExplanationObjectInput,
  target: EntityRef,
  dependencies: TaskActionExplanationServiceDependencies,
): EntityActionExplanationV1 {
  const evaluated = new Map(
      evaluateTaskActionCapability({
        action,
        snapshot: input.snapshot,
        actor: dependencies.actor,
        closeoutGates: input.closeoutGates,
        completionContext: input.completionContext,
      }).map((criterion) => [criterion.criterionRef, criterion]),
    ),
    criteria = Object.freeze(
      action.criteria.map((criterion): EntityActionCriterionExplanationV1 => {
        const result = evaluated.get(criterion.ref);
        if (!result) throw new Error(`Task Action criterion ${criterion.ref} has no evaluation result.`);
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
    throw new Error("Task Action authorization decision does not match the actor, target, and canonical cut.");
  return Object.freeze({
    action: actionDescriptor("task", catalogRef, action, dependencies.usage),
    target: Object.freeze({ ref: target, revision: input.entity.revision }),
    available: authorizationDecision.outcome === "allowed" && unmetCriteria.length === 0,
    criteria,
    unmetCriteria,
    authorizationDecision,
    nextActions,
    evaluatedAtCut: input.evaluatedAtCut,
  });
}
