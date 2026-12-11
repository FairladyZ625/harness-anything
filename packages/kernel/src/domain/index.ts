export { currentActionEnvelopeVersion, validateActionEnvelope } from "./action-envelope.ts";
export { commandInterceptionIssues } from "./command-interceptions.ts";
export { validateRetiredCiRunObservationEvent } from "./ci-run-observation-retired-event.ts";
export type { ActionEnvelope } from "./action-envelope.ts";
export type { AuthorizationDecision } from "./receipt-frame.ts";
export { parseDeviceAuthorizationLimits } from "./device-authorization-limits.ts";
export type { DeviceAuthorizationLimits } from "./device-authorization-limits.ts";
export { decisionProviderVendors } from "./decision-provider.ts";
export type {
  AdvisoryDecision,
  DecisionOption,
  DecisionPortFailureCode,
  DecisionProviderMetadata,
  DecisionProviderProbe,
  DecisionProviderRecord,
  DecisionProviderVendor,
  DecisionQuestion,
  DecisionRequest,
  DecisionUsage,
} from "./decision-provider.ts";
export {
  decisionWhenMatches,
  decisionPointBindingDigest,
  type DecisionEventName,
  type DecisionInputField,
  type DecisionReadSurface,
  type DecisionQuestionDeclaration,
  type DecisionPointDeclaration,
} from "./decision-point.ts";
export { decisionEventDescriptor, decisionReadSurfaces } from "./decision-event-catalog.ts";
export {
  ENTITY_ACTION_EXPLANATION_SCHEMA,
  validateEntityActionExplainRequest,
  validateEntityActionExplanationSet,
} from "./entity-action-explanation.ts";
export type {
  EntityActionCriterionExplanationV1,
  EntityActionExplainRequestV1,
  EntityActionExplanationFailureCode,
  EntityActionExplanationSetV1,
  EntityActionExplanationSubjectV1,
  EntityActionExplanationV1,
} from "./entity-action-explanation.ts";
export type { EntityActionUnmetCriterionV1, TaskRiskTierAdviceV1 } from "./receipt-domain-registry.ts";
export type { DecisionCapabilityId, DecisionCapabilityReason } from "./decision-board-projection.ts";
export { isTerminalDecisionState } from "./decision-board-projection.ts";
export {
  activeMaterializationHolds,
  evaluateOrdinaryDecisionConvergence,
  materializationEntityRef,
  materializationState,
  terminalDecisionMaterializationStates,
  type CanonicalMaterializationState,
  type OrdinaryDecisionConvergenceReason,
} from "./entity-relation.ts";
export { taskIncludedByNodeMaterializationPolicy, type NodeTaskMaterializationPolicy } from "./task-wip-policy.ts";
export { actionReceiptGuidance } from "./entity-action-descriptor.ts";
export { evaluateTaskActionCapability, taskLifecycleNextActions } from "./task-action-capability.ts";
export { actionDeclarations, actionPresentation, isArtifactActionIngressKind } from "./action-declaration.ts";
export { artifactActionPoliciesByKind, registeredArtifactActionPolicyActions } from "./artifact-action-declarations.ts";
export {
  assertAcyclicPolicyGroups,
  decodeAuthorizationResource,
  deriveBasePolicyGroups,
  effectivePolicyGroupScopes,
  encodeAuthorizationResource,
} from "./policy-groups.ts";
export type { AuthorizationResource, PolicyGroup } from "./policy-groups.ts";
export { durableActionKinds, policyActionDeclarations } from "./action-declaration.ts";
export {
  actionAuthorizationTarget,
  actorAuthorizationRef,
  createWriteAuthorizationBoundary,
  isAuthorizationScopeMismatch,
  resourceScopeForAuthorizedWrite,
  AuthorizationScopeMismatchError,
} from "./authorization-capability.ts";
export type {
  AuthorizedCapability,
  AuthorizedResourceScope,
  AuthorizedTargetCheck,
  AuthorizedWriteScopeInput,
} from "./authorization-capability.ts";
export { REPLAY_TASK_GRAPH } from "./task-graph.ts";
export { TASK_LIFECYCLE_TRANSITIONS } from "./task-lifecycle.contract.ts";
export type { CompleteTaskCommand } from "./task-lifecycle.contract.ts";

export {
  approvedReviewHistoryForExecution,
  consentedApprovedReviewForExecution,
  hasEffectiveReviewForExecution,
  reviewsForExecution,
  reviewVerdicts,
} from "./review.ts";
export type { ReviewDecisionCheckV1, ReviewFindingV1, ReviewV1 } from "./review.ts";

export { reviewFindingLabels, reviewFindingCategories, reviewReverifyModes } from "./review.ts";
export type { ReviewFindingCategory, ReviewFindingLabel, ReviewReverifyMode } from "./review.ts";
export { ownerVerifiableFindingCategories, reviewReverifyRoute } from "./review-reverify.ts";
export type { ReviewReverifyRoute } from "./review-reverify.ts";

export { explainStatusTransition, isDomainStatus, isTerminalStatus } from "./lifecycle-status.ts";
export type { DomainStatus } from "./lifecycle-status.ts";

export {
  type CloseoutSnapshot,
  type CompletionDeliveryStatus,
  deliveryTargetRef,
  closeoutReadiness,
  completionGateIds,
  currentExecutionCuts,
  gateResults,
  judgeGateWitnesses,
  waivableAutomatedFail,
  currentSubmittedExecutions,
  isRetiredCiRequirement,
} from "./closeout-readiness.ts";
export { isRetiredCodeDocRequirement } from "./code-doc-retirement.ts";
export {
  completionEvidenceBasis,
  judgeCompletionEvidence,
  OVERRIDE_RATIONALE_MIN_LENGTH,
  validOverrideRationale,
} from "./completion-evidence.ts";
export type { CompletionEvidenceJudgment, CompletionEvidenceV1 } from "./completion-evidence.ts";
export { blockingOf, dispatchPrerequisitesOf, stackedDeliveryBaseline } from "./task-blocking.ts";
export type { BlockingLabel } from "./task-blocking.ts";

export {
  assessTransitionDocument,
  missingPublicPrCloseoutSections,
  submissionFromCloseout,
  assertTransitionDocumentReady,
  requireTransitionDocumentKind,
  transitionDocumentContract,
} from "./transition-document-readiness.ts";
export type { MarkdownDocumentContract } from "./transition-document-readiness.ts";

export { freshnessReasonOf } from "./decision-coverage.ts";
export type { FreshnessReason, FreshnessReasonInput } from "./decision-coverage.ts";

export { assessFactRetirement, validFactStillHoldsAttestation } from "./fact-retirement-readiness.ts";
export type { FactRetirementAssessment, FactStillHoldsAttestation } from "./fact-retirement-readiness.ts";

export { summarizeWorkspace, workspaceTaskStatus } from "./workspace-summary.ts";
export {
  classifyModule,
  classifyPath,
  isProductionPath,
  isTestPath,
  normalizeRepoPath,
  productionDeltaFromNumstat,
  parseNumstatRecords,
} from "./production-delta.ts";
export {
  SUBMISSION_FACTS_END,
  SUBMISSION_FACTS_START,
  historicalReadConclusions,
  readSubmissionFacts,
  renderSubmissionFacts,
  replaceSubmissionFacts,
  upsertCloseoutSubmissionFacts,
} from "./submission-facts.ts";
export { classifyProtectedChanges, deriveProtectedSurfaceRules } from "./protected-surface-governance.ts";
export {
  describeDependencyChange,
  hasDependencyChange,
  readDependencyDeclarations,
  replaceDependencyDeclaration,
  validateDependencyDeclaration,
} from "./dependency-declaration.ts";
export { governanceDecisionAuthority, renderTaskPrBody } from "./task-pr-body.ts";

export {
  taskBoardPlacement,
  taskCapabilities,
  taskPhase,
  taskPhaseSteps,
  taskRisk,
  taskVisibility,
} from "./task-board-projection.ts";
export type {
  TaskBoardColumnId,
  TaskCapabilityId,
  TaskCapabilityReason,
  TaskPhaseReason,
} from "./task-board-projection.ts";

export {
  DEFAULT_TASK_WIP_LIMIT,
  admitTaskExecutionWip,
  deriveTaskRoot,
  hasCloseoutEvidence,
  isExecutionWipTask,
  parseTaskWipLimit,
  serializeTaskWipRootRow,
  taskWipOccupyingStatuses,
  taskWipRootRowFields,
} from "./task-wip-policy.ts";
export type { TaskWipRootRow, TaskWipSnapshotEntryV1 } from "./task-wip-policy.ts";
export { deriveTaskWorktreeBinding } from "./repository-diff-binding.ts";
export type { TaskWorktreeBindingV1 } from "./repository-diff-binding.ts";

export { parseEntityRef } from "./entity-ref.ts";
export type { EntityRef } from "./entity-ref.ts";
export { compileEntityPinEvent } from "./entity-pin-event.ts";

export { buildCausalGraphView } from "./causal-graph-view.ts";
export type { CausalGraphEdgeInput, CausalGraphNodeInfo } from "./causal-graph-view.ts";

export { verifyDelegatedExecutionToken } from "./delegated-execution-token.ts";
export type { DelegatedExecutionToken, DelegatedExecutionTokenReasonCode } from "./delegated-execution-token.ts";

export {
  compileDecisionWrite,
  decisionAcceptReviewReadiness,
  decisionMachineDigest,
  decisionReviewContentDigest,
  decisionStates,
  decisionWritePlan,
} from "./decision-event.ts";
export type {
  DecisionAcceptReviewReadiness,
  DecisionAmendableSnapshot,
  DecisionDocumentState,
  DecisionEventV1,
  DecisionState,
} from "./decision-event.ts";
export { DECISION_DOCUMENT_POLICY_ID } from "./decision-event.ts";
export type { DecisionRelationLinkResolver } from "./decision-event.ts";
export {
  compileFactArchiveWrite,
  compileFactUnarchiveWrite,
  compileFactWrite,
  FACT_DOCUMENT_POLICY_ID,
  factWritePlan,
} from "./fact-event.ts";
export type {
  CompiledFactWrite,
  FactContentBlob,
  FactDocumentRecord,
  FactEventDraftV1,
  FactEventV1,
  SupersededFactDocumentSource,
} from "./fact-event.ts";

export { CONTRACT_VERSION_1_0, isContractVersion, isContractVersionCompatible } from "./contract-version.ts";
export type { ContractVersion } from "./contract-version.ts";
export { normalizePersistedTimestamp, timestamp } from "./timestamp.ts";

export {
  baseEntityPolicyActions,
  entityContentPath,
  entityContentRoot,
  entityDocumentPath,
  getExecutableEntityAction,
  getEntityKindContract,
  getTaskActionForTransition,
  requireEntityStoreKindContract,
} from "./entity-kind-registry.ts";
export type {
  EntityActionContract,
  EntityActionInputField,
  EntityResidencyFacets,
  EntityStoreKindContract,
} from "./entity-kind-registry.ts";
// 只导出有消费者的两个:目录构造与结果校验。schema id / 序列化 / 错误类型由
// daemon 的 schema registry 按路径引用(与 entity-action-explanation 同一惯例),
// 不进 kernel 公共面。
export { buildEntityKindCatalog, validateEntityKindCatalog } from "./entity-kind-catalog.ts";
export type { EntityKindCatalogV1 } from "./entity-kind-catalog.ts";

export { deriveUseCaseProjectionInputs } from "./use-case-projection-catalog.ts";
export type { UseCaseProjectionName } from "./use-case-projection-catalog.ts";

export { projectBaseEntityAtCut, requireEntityTypeContract } from "./base-entity.ts";
export type { BaseEntity } from "./base-entity.ts";
export {
  compiledRelationDirections,
  compileVerticalContract,
  pinnedArtifactKindContract,
} from "./vertical-contract.ts";
export type { CompiledArtifactKindContract, CompiledVerticalContract } from "./vertical-contract.ts";
export { resolveGovernedRelationAuthority } from "./governed-relation-authority.ts";
export { composeCanonicalRelationDirections, declaredRelationTriples } from "./relation-direction.ts";
export type { CanonicalRelationDirection } from "./relation-direction.ts";
export { findRelationCycleWitnesses } from "./relation-cycle.ts";
export type { RelationCycleEdge, RelationCycleWitness } from "./relation-cycle.ts";
export { isAcyclicRelationType } from "./relation-type-registry.ts";
export type {
  EntityActionCriterionFailure,
  EntityActionCompileInput,
  EntityActionDraft,
  EntityActionExecutionContract,
} from "./entity-action-execution.ts";
export { attributeEntityActionCriterion, entityActionCriterionFailure } from "./entity-action-execution.ts";
export { runtimeSessionActionIds } from "./runtime-session-action-contract.ts";
export type { RuntimeSessionActionDraft } from "./runtime-session-action-contract.ts";
export { squadActionUsage } from "./squad-action-contract.ts";

export {
  deriveRelationId,
  derivesRelationClause,
  assignmentRationale,
  parseAssignmentExpiry,
  parseAwaitsRequest,
  normalizeLegacyRelationState,
  relationDirections,
  relationIsCurrent,
  relationStates,
  relationStrengthForType,
  relationTypes,
} from "./entity-relation.ts";
export {
  compileRelationDocumentWrite,
  compileRelationRetiredEvent,
  isRelationEvent,
  reduceRelationEntity,
  relationEventWritePlan,
  relationRecord,
} from "./relation-event.ts";
export type { RelationDocumentUpdate, RelationEventV1 } from "./relation-event.ts";
export { compileEntityDocumentRematerialization } from "./entity-document-event.ts";
export type { EntityDocumentUpdate } from "./entity-document-event.ts";
export { factLiveness } from "./fact-liveness.ts";
export type { RelationDirection, RelationState, RelationType } from "./entity-relation.ts";
export { assignmentMatchesViewer } from "./assignment-viewer.ts";
export type { AssignmentRelationLike } from "./assignment-viewer.ts";
export { migrateTaskAssignments } from "./assignment-migration.ts";
export {} from "./entity-freshness.ts";
export type {} from "./entity-freshness.ts";
export { deriveTaskReadSet, taskReadSetRelationCandidates } from "./task-read-set.ts";
export type { TaskReadSet, TaskReadSetCounterpart } from "./task-read-set.ts";

export { DomainConflictError, normalizeDomainError } from "./errors.ts";
export type { CoreDomainError } from "./errors.ts";

export { createScheduleV1, nextScheduleOccurrence, validateScheduleV1 } from "./schedule.ts";
export type {
  ScheduleActiveRunV1,
  ScheduleBuiltinParamsV1,
  ScheduleLastRunV1,
  ScheduleMissedReason,
  ScheduleRunOutcome,
  ScheduleTriggerV1,
  ScheduleV1,
} from "./schedule.ts";
export { compileScheduleDefinitionEvent, isScheduleEvent } from "./schedule-event.ts";
export type { ScheduleActionDraft } from "./schedule-action-contract.ts";

export {
  AGENDA_PIN_LIMIT_SETTING,
  DEFAULT_WORKTREE_SETUP_STEP_TIMEOUT_MS,
  DEFAULT_BACKUP_EXECUTION_LIMIT_MS,
  DEFAULT_PROVIDER_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_RUNTIME_STALL_TIMEOUT_MS,
  DEFAULT_GUI_CONNECT_TIMEOUT_MS,
  DEFAULT_GUI_REQUEST_TIMEOUT_MS,
  INITIAL_SETTINGS_V1,
  SETTINGS_DECLARATION_RUNTIME,
  SETTINGS_FIELD_GROUPS,
  SETTINGS_FIELD_PRESENTATION,
  SETTINGS_ID,
  localSettings,
  parseLocalSettings,
  readGateSettings,
  readSettingsFacet,
  repositorySettings,
  serializeLocalSettings,
  validateRepositorySettings,
  validateSettingsV1,
  withoutUndeclaredSettingsFields,
  writeGatesFacet,
  writeRepositorySettingsFacet,
} from "./settings.ts";
export type { DecisionReviewRequirement, LocalSettingsV1, RepositorySettingsV1, SettingsV1 } from "./settings.ts";
export { SettingsDeclarationError } from "./settings.ts";
export { DEFAULT_CLOSEOUT_SETTINGS, effectiveCloseoutGates } from "./settings-closeout.ts";
export type { CloseoutGate, CloseoutSettingsV1 } from "./settings-closeout.ts";
export { compileSettingsChangedEvent, isSettingsEvent } from "./settings-event.ts";
export {
  applyVerticalKindCommand,
  compileVerticalDeclarationEvent,
  VERTICAL_DECLARATION_PATH,
} from "./vertical-declaration.ts";
export type { VerticalDeclarationDocumentV1, VerticalKindCommandResult } from "./vertical-declaration.ts";
export { buildVerticalDeclarationRead } from "./vertical-declaration.ts";
export { artifactLocatorKinds } from "./vertical-definition.ts";
export type { VerticalDefinition } from "./vertical-definition.ts";
export { settingsUpdateInputFields } from "./settings-action-contract.ts";
export { repositorySettingsActionValues } from "./settings-action-values.ts";
export type { SettingsActionDraft } from "./settings-action-contract.ts";

export {
  evaluatePersonActionCapability,
  personActionCriterionRef,
  personActionIds,
  personActionUsage,
  type PersonActionId,
} from "./person-action-contract.ts";

export {
  agentDeclarationContentDigest,
  judgeUnshareCompensation,
  localDeclarationMatchesSharedValue,
  requestedAgentScopeFromAction,
  resolveAgentScope,
  entityNonEmpty,
  entitySlug,
  parseAgentDeclarationV1,
  resolveAgentHostAccess,
  DEFAULT_AGENT_HOST_ACCESS,
  runtimeEffortValues,
  parseSquadDeclarationV1,
  validateAgentDeclarationV1,
  validateSquadDeclarationV1,
} from "./agent-squad-schema.ts";
export type {
  AgentScope,
  LocalAgentRecordV1,
  LocalAgentStorePort,
  LocalAgentTransferIntent,
  LocalAgentWriteOptions,
  AgentDeclarationV1,
  AgentEntityKind,
  AgentHostAccess,
  AgentMcpPolicy,
  AgentPermissionMode,
  AgentRole,
  AgentRuntimeTargetV1,
  RuntimeEffort,
  AgentSkillDeclarationV1,
  SquadDeclarationV1,
} from "./agent-squad-schema.ts";
export { EntitySchemaContractError } from "./entity-json-schema.ts";
export { artifactEntityImportActionInput } from "./artifact-entity-actions.ts";

export {
  compileEntityContentObserved,
  compileEntityReferenceDeclared,
  compileEntityArchived,
  compileEntityUpdated,
  compileEntityTargetMissing,
  compileEntityDeleted,
  compileAgentRetired,
  compileEntityUpsert,
  type EntityContentObservedBundle,
  type AgentRetiredBundle,
  type EntityDeletedBundle,
  type EntityTargetMissingBundle,
  type EntityReferenceDeclaredBundle,
  type EntityUpsertBundle,
} from "./entity-event-compile.ts";
export {
  contractForDeclarationEvent,
  entityDeletedWritePlan,
  agentRetiredWritePlan,
  entityUpsertWritePlan,
  isEntityDeclarationEvent,
  isEntityEvent,
} from "./entity-event.ts";
export {
  ENTITY_CONTENT_POLICY_ID,
  MAX_ENTITY_CONTENT_OBJECT_BYTES,
  entityDirectoryFootprint,
  entityOwnedDirectories,
  entityRetiredDirectories,
  type EntityContentDirectory,
  type EntityContentRetirement,
  type EntityOwnedContentV1,
} from "./entity-owned-content.ts";
export type { EntityContentBlob, EntityEventV1 } from "./entity-event.ts";
export {
  artifactEntityContractSnapshot,
  artifactImportOperationId,
  importBindingGeneration,
  artifactObservationId,
  artifactMutationOperationId,
  canonicalArtifactLocator,
  canonicalArtifactReferenceSourceIdentity,
  canonicalSourceIdentity,
  decodeArtifactDescriptor,
  deriveArtifactContentVersion,
  isArtifactEntityId,
  mintArtifactEntityId,
  ARTIFACT_ENTITY_ID_BYTES,
} from "./artifact-entity.ts";
export type {
  ArtifactAttributeValue,
  ArtifactContentWitness,
  ArtifactDescriptor,
  ArtifactLocator,
  ArtifactSourceIdentityInput,
} from "./artifact-entity.ts";

export { type ExecutionDelegationRecord } from "./execution-delegation.ts";

export { parseDelegatedExecutionToken } from "./delegated-execution-token.ts";

export { type ExecutionDelegationEventV1 } from "./execution-delegation-event.ts";

export {
  DISPATCH_LIFECYCLE_PAGE_LIMIT,
  DISPATCH_LIFECYCLE_MODEL_VERSION,
  dispatchAdmissionBlocker,
  dispatchAdmissionRefusal,
  dispatchGroupIsActive,
  dispatchLifecycleAddress,
  dispatchLifecycleEventTypes,
  dispatchLifecycleView,
  dispatchLifecycleSummary,
  dispatchLifecycleHasPendingWork,
  dispatchPermissionEvidence,
  isDispatchAttemptCancelled,
  isDispatchAttemptExitedUnsettled,
  isExhaustedDispatchTerminal,
  isSettledDispatchFailure,
  scheduledFallbackNotBefore,
  dispatchOwner,
  dispatchOwnerForNode,
  previewDispatchLifecycleOutcome,
  reduceDispatchLifecycle,
  type DispatchLifecycleGroup,
  type DispatchLifecycleQuery,
  type DispatchLifecycleRead,
  type DispatchLifecycleSummary,
  type DispatchLifecycleView,
} from "./dispatch-lifecycle.ts";

export {
  computeAgentDeclarationDigest,
  computeSkillSnapshotDigest,
  verifyBareProviderSessionResumeIdentity,
  verifyDispatchSnapshotFence,
  type PriorProviderSessionIdentity,
  type SkillSnapshotFileDigest,
  type SkillSnapshotUnitDigest,
} from "./agent-dispatch-identity.ts";
export { digest as isSha256Digest } from "./digest.ts";
