import { readFleetLeases } from "@harness-anything/application/queries";
import { readCanonicalEventPage, readTaskSubmissionArtifacts } from "@harness-anything/application/queries";
import { canonicalEventReadRequest } from "@harness-anything/kernel";
import type { RepoCellApiContext } from "./repo-cell-types.ts";
import { requireTaskPackageMaterialization, settleAuthoredMaterialization } from "./repo-cell-materialization.ts";
import { scheduleOccurrenceSettlementOwner } from "./schedule-runtime-outcome.ts";
import { makeSquadCanonicalReader } from "@harness-anything/application/internal/queries/squad-canonical-read.ts";
import { readCanonicalRuntimeResult } from "./runtime-result-read.ts";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { resolveHarnessLayout, sha256Bytes } from "@harness-anything/kernel";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { writeFileDurably, removeFileDurably } from "../../../storage/src/durable-file.ts";
import {
  queryPayloadFacets as sharedQueryPayloadFacets,
  taskListQueryFromPayload,
} from "@harness-anything/application/internal/queries/repo-query-payload.ts";
import { runRuntimeHandoff } from "./runtime-handoff.ts";
import {
  activeTaskClaimFence,
  requireCurrentExecutionScope,
  taskExecutionSurfaces,
} from "./runtime-execution-scope.ts";
import {
  issueRuntimeExecutionCredential,
  runtimeExecutionLifetimeMs,
  readRuntimeExecutionPrincipal,
  runtimeExecutionActor,
  type RuntimeExecutionPrincipal,
} from "./runtime-execution-credential.ts";
import { assertWriterEpochFenceDescriptor, withPgReadSnapshot } from "@harness-anything/storage";
import { executeBuiltinScheduleOccurrence, type BuiltinExecutorCell } from "./schedule-builtin-executor.ts";
import { recordReadWorkerDeferredDelivery } from "./task-delivery-containment-async.ts";
import { readTaskCompletion } from "./task-completion-read.ts";
import { readNodeAutoClaimTaskBasisFromProjection } from "./node-auto-claim-basis.ts";
import { readReckoningSignals } from "@harness-anything/application/internal/queries/reckoning-signals.ts";
import { readTaskRuntimeContext } from "./task-runtime-context-read.ts";
import { enqueueRuntimePublication } from "./runtime-publication-queue.ts";
import { prepareCenterReviewFallback } from "./task-review-dispatch.ts";
import { readLocalAgentRecords } from "./local-agent-store.ts";
import { closeFleetMirrorCaches } from "./fleet-edge-mirror.ts";

import { dossierReads } from "./dossier-actions.ts";
import { readDecisionPointSettings } from "./decision-point-settings-read.ts";
import { daemonSettingsRead } from "./protocol/daemon-settings-read-types.ts";
import { decisionStateWords } from "./protocol/daemon-protocol-vocabulary.ts";
import { settingsLastChanged, settingsSingletonRevision } from "./repo-cell-settings-state.ts";
import { settleWriteReceipt } from "@harness-anything/application/internal/commands/write-receipt-settlement.ts";
import { repoCellStatus, repoCellStatusCuts } from "./repo-cell-status.ts";
import {
  assertCurrentWriter,
  buildVerticalDeclarationRead,
  buildEntityKindCatalog,
  deriveUseCaseProjectionInputs,
  durableActionKinds,
  isArtifactActionIngressKind,
  relationDirections,
  relationStates,
  relationTypes,
  runtimeSessionActionIds,
  type DecisionProjectionRow,
  type TaskProjectionListQuery,
  type ScheduleV1,
  type WriteReceipt,
} from "@harness-anything/kernel";
import { type PresetRunReceiptV1 } from "@harness-anything/preset";
import { readAgentEntityGuiProjection } from "./agent-entities.ts";
import { readAgentHistory, readAgentVersion, type AgentVersionPorts } from "./agent-version-read.ts";
import { makeRepoCellCommandRunner } from "./repo-cell-command-run.ts";
import {
  canonicalVertical,
  compiledArtifactKinds,
  describeCurrentArtifact,
  resolveEntityReadKind,
} from "./artifact-entity-action.ts";
import {
  readCanonicalVerticalDeclaration,
  requireCanonicalVerticalDeclaration,
} from "./vertical-declaration-action.ts";
import { readDeclaredEntityRows } from "./entity-rows-read.ts";
import { readEntityContent, type EntityContentSource } from "./entity-content-read.ts";
import { readEntityLocator } from "./entity-locator-read.ts";
import { readAgentSkillsGui } from "./agent-skills.ts";
import { dispatchAttribution, readTaskDispatches } from "./dispatch-read.ts";
import { readTaskDeliveryDiff } from "./task-delivery-diff-read.ts";
import {
  decisionFullListRows,
  decisionReviewSummaryRow,
} from "@harness-anything/application/internal/queries/decision-review-read.ts";
import { agentRuntimeTokenUsageReadHandlers } from "./agent-runtime-token-usage.ts";
import {
  admitUseCaseProjectionSelector,
  type DaemonUseCaseProjectionResult,
} from "./protocol/daemon-protocol-results.ts";
import { listProjectedTaskDocuments, readProjectedDocument } from "./doc-sync-actions.ts";
import { readArtifactsGui } from "./artifacts-gui-read.ts";
import { completeDecisionListReadiness } from "./decision-readiness-async.ts";
import { readObserveTail } from "./observe-tail.ts";
import { readSchedulesGui } from "./schedules-gui-read.ts";
import { readCollaboratorSchedules } from "@harness-anything/application/internal/queries/schedule-projection.ts";
import { readScheduleRuns } from "@harness-anything/application/internal/queries/schedule-runs-read.ts";
import { readRepoInFlightWork } from "./repo-in-flight-work.ts";
import {
  commandDescriptorForAction,
  type DaemonDecisionListResult,
  type DaemonGuiReadResultMap,
  type DaemonRelationGraphFacetPayload,
} from "./protocol/daemon-protocol.contract.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import type {
  DaemonGuiReadHandlers,
  RepoCell,
  RepoCellBinding,
  RepoCellQueueObservation,
  RepoCellReadMethod,
  RepoTaskAction,
} from "./repo-cell-types.ts";
import {
  evaluateRepoCellAction,
  bindVerifiedExecutorClaim,
  collectTaskAuthorizationAncestry,
} from "./repo-cell-authorization.ts";
import { admitRepoMode } from "./repo-mode.ts";
import { makeTaskQueryReadModel } from "./task-query-read.ts";
import { chainRepoCellWrite, repoCellTaskQueryJudgmentsFor } from "./repo-cell.ts";
import { readRepoHomeSummaryFromProjection } from "./home/home-summary-read.ts";
import type { RepoHomeSummaryQuery } from "./home/home-overview-types.ts";
import { workspaceSummaryFromProjection } from "@harness-anything/application/internal/queries/workspace-summary-read.ts";
import { workspaceScopeFromProjection } from "@harness-anything/application/internal/queries/workspace-scope-read.ts";
import { workIndexFromProjection } from "@harness-anything/application/internal/queries/work-read.ts";
import { workTopologyFromProjection } from "@harness-anything/application/internal/queries/work-topology-read.ts";
import { workBriefsFromProjection } from "@harness-anything/application/internal/queries/work-briefs-read.ts";
import { readCollaboratorDecisions } from "@harness-anything/application/internal/queries/collaborator-reads.ts";

import { explainAuthenticationRequired, readTaskActionExplanation } from "./task-action-explanation-read.ts";
import { commitRuntimeSessionAction, settleUnlaunchedRuntimeSession } from "./runtime-session-action-runtime.ts";
import { prepareRuntimeSettlement } from "./repo-cell-runtime-settlement.ts";
import { readTaskWipSnapshot, type TaskQueryCell } from "./repo-cell-task-query.ts";
import {
  agendaQueryFromPayload,
  taskDispatchesPayloadFromCell,
} from "@harness-anything/application/internal/queries/repo-cell-read-payloads.ts";

export const repoCellSynchronousRead = Symbol("repoCellSynchronousRead");

export interface RepoCellSynchronousRead {
  readonly [repoCellSynchronousRead]: <M extends RepoCellReadMethod>(
    method: M,
    payload?: Readonly<Record<string, unknown>>,
    binding?: RepoCellBinding,
  ) => DaemonGuiReadResultMap[M];
}

function agendaViewerContext(binding: RepoCellBinding): {
  readonly principalId: string;
  readonly nodeId?: string;
  readonly teamIds: readonly string[];
} {
  if (binding.personalReadScope !== undefined)
    return { principalId: binding.personalReadScope.personId, teamIds: binding.personalReadScope.teamIds };
  const nodeId =
      typeof binding.source === "object" && binding.source.kind === "node" ? binding.source.nodeId : undefined,
    cachedTeamIds = binding.taskClaimant?.teamIds;
  if (cachedTeamIds !== undefined)
    return {
      principalId: binding.actor.principal.personId,
      ...(nodeId === undefined ? {} : { nodeId }),
      teamIds: cachedTeamIds,
    };
  return { principalId: binding.actor.principal.personId, ...(nodeId === undefined ? {} : { nodeId }), teamIds: [] };
}

export function createRepoCellApi(apiContext: RepoCellApiContext): Omit<RepoCell, "terminal" | "liveRuntimeActivity"> &
  RepoCellSynchronousRead & {
    liveRuntimeActivity?: RepoCell["liveRuntimeActivity"];
    stopPendingSpawns: () => Promise<void>;
  } {
  // Backup lifetimes serialize independently of ledger writes: retention cannot remove
  // another builtin's in-progress snapshot. A replay shares the same claim's execution.
  const builtinRuns = new Map<string, Promise<WriteReceipt>>();
  const context = apiContext;
  const bindExecutorClaimAtWriterCut = (
    action: RepoTaskAction,
    binding: RepoCellBinding,
    queueObservation?: RepoCellQueueObservation,
  ) => {
    if (
      action.executor == null ||
      (!(durableActionKinds as readonly string[]).includes(action.kind) && !isArtifactActionIngressKind(action.kind))
    )
      return {
        queued: false as const,
        result: bindVerifiedExecutorClaim({ action, binding, projection: context.projection, now: context.now() }),
      };
    context.queueDepth += 1;
    const pending = chainRepoCellWrite(
      context.tail,
      () => {
        return bindVerifiedExecutorClaim({ action, binding, projection: context.projection, now: context.now() });
      },
      {
        queue: context.writeQueue,
        onDequeued: () => {
          context.queueDepth -= 1;
        },
        label: queueObservation?.label ?? { command: action.kind, requestId: null },
        ...(queueObservation ? { observation: queueObservation } : {}),
      },
    );
    context.tail = pending.then(
      () => undefined,
      () => undefined,
    );
    return { queued: true as const, result: pending };
  };
  const run = makeRepoCellCommandRunner(context);
  const presetRun: RepoCell["presetRun"] = async (action, binding, onSettled, queueObservation) => {
    const bound = bindExecutorClaimAtWriterCut(action, binding, queueObservation);
    ({ action, binding } = bound.queued ? await bound.result : bound.result);
    const command = commandDescriptorForAction(action.kind),
      authorizationDecision =
        action.kind === "preset-run-start"
          ? await evaluateRepoCellAction({
              action,
              binding,
              repoId: context.input.repoId,
              actionId: context.operationId(
                action,
                binding,
                context.input.repoId,
                context.store.readHead()?.revision ?? 0,
              ),
              revision: context.store.readHead()?.revision ?? 0,
              now: context.now(),
              readTask: (taskId) => context.projection.read(taskId).snapshot.task,
            })
          : undefined,
      reject = (code: string): PresetRunReceiptV1 => ({
        schema: "preset-run-receipt/v1",
        runId: typeof action.runId === "string" ? action.runId : "run_invalid",
        outcome: "op_rejected",
        phase: "op_rejected",
        phases: ["op_rejected"],
        code,
        ...(authorizationDecision ? { authorizationDecision } : {}),
      }),
      admission = admitRepoMode(context.mode, command, binding.source);
    if (authorizationDecision?.outcome === "denied") return reject("authorization_denied");
    if (!admission.ok) return reject(admission.code);
    if (context.state !== "attached") await context.attemptRecovery();
    if (context.state !== "attached") return reject("repo_unavailable");
    const queuedAdmission = admitRepoMode(context.mode, command, binding.source);
    if (!queuedAdmission.ok) return reject(queuedAdmission.code);
    return action.kind === "preset-run-status"
      ? context.presetProcess.status(context.requiredCellText(action.runId, "runId"))
      : action.kind === "preset-run-start"
        ? context.presetProcess
            .start(
              {
                presetId: context.requiredCellText(action.presetId, "presetId"),
                entrypoint: context.requiredCellText(action.entrypoint, "entrypoint"),
                ...(typeof action.taskId === "string" ? { taskId: action.taskId } : {}),
                ...(action.inputs && typeof action.inputs === "object" && !Array.isArray(action.inputs)
                  ? { inputs: action.inputs as Readonly<Record<string, unknown>> }
                  : {}),
                idempotencyKey: context.requiredCellText(action.idempotencyKey, "idempotencyKey"),
              },
              {
                onSettled,
                admitProduce: (kind: string) => {
                  try {
                    return (
                      (durableActionKinds as readonly string[]).includes(kind) || isArtifactActionIngressKind(kind)
                    );
                  } catch {
                    return false;
                  }
                },
                publish: async (produced: RepoTaskAction) => {
                  const receipt = await run(produced, binding, undefined, undefined, queueObservation);
                  if (receipt.outcome === "no_changes")
                    throw context.cellCodedError(
                      "invalid_preset_receipt",
                      "Preset-produced writes cannot settle as no_changes.",
                    );
                  return {
                    outcome: receipt.outcome,
                    ...(receipt.code ? { code: receipt.code } : {}),
                  };
                },
              },
            )
            .then((receipt) => ({ ...receipt, authorizationDecision: authorizationDecision! }))
        : reject("unsupported_command");
  };
  const agentVersionPorts = (): AgentVersionPorts => ({ projection: context.projection, store: context.store });
  const readHandlers = {
    "repo.dossier.status": () => dossierReads(context.extracted).status(),
    "repo.dossier.read": (payload: Readonly<Record<string, unknown>>) =>
      dossierReads(context.extracted).read(payload.slotId),
    "repo.dossier.context.read": (payload: Readonly<Record<string, unknown>>) =>
      dossierReads(context.extracted).context(payload.slotId, payload.maxWatermark, {
        afterWatermark: payload.afterWatermark,
        bootstrap: payload.bootstrap,
      }),
    "repo.events.read": (payload: Readonly<Record<string, unknown>>) => {
      const page = readCanonicalEventPage(context.store, context.input.repoId, canonicalEventReadRequest(payload));
      const generation = context.store.ledgerMetadata().generation;
      return {
        ...page,
        cursor: {
          repoId: context.input.repoId,
          generation,
          workspaceRevision: page.nextAfterRevision,
          eventSequence: page.nextAfterRevision,
        },
        snapshotHighWatermark: page.headRevision,
      };
    },
    "repo.reckoning.signals.read": (payload: Readonly<Record<string, unknown>>) => ({
      ok: true as const,
      ...readReckoningSignals(
        context.projection,
        typeof payload.generatedAt === "string" ? payload.generatedAt : context.now(),
        typeof payload.windowHours === "number"
          ? payload.windowHours
          : storageReadPolicy.defaultValue.reckoningWindowHours,
      ),
    }),
    // settings 原样返回(含 locale);values 为 kernel 拍平的动作值面(键 = 契约字段)。
    // revision 是与写路径同源的乐观并发令牌;lastChanged 只作归因展示。
    "repo.settings.read": () =>
      daemonSettingsRead(
        context.settings.read(),
        settingsSingletonRevision(context.projection),
        settingsLastChanged(context.projection),
        readDecisionPointSettings(readCanonicalVerticalDeclaration(context.projection)?.definition ?? null),
      ),
    "repo.tasks.list": (payload: Readonly<Record<string, unknown>>, binding?: RepoCellBinding) => {
      const query = taskListQueryFromPayload(payload, context.cellCodedError);
      if (payload.attestationOnly === true)
        return queryRead().guiTasks(
          { ...query, activePackagesOnly: true, openOnly: true },
          collaboratorInvolvement(payload, binding),
          true,
        );
      const scope = collaboratorScope(payload);
      return queryRead().guiTasks(
        query,
        scope.scopePersonId !== undefined || scope.filterPersonId !== undefined || scope.filterNodeId !== undefined
          ? scope
          : undefined,
      );
    },
    "repo.tasks.wip": () => readTaskWipSnapshot(context as unknown as TaskQueryCell),
    "repo.works.index": (payload) => workIndexFromProjection(context.projection, collaboratorScope(payload)),
    "repo.work.topology.read": (payload: Readonly<Record<string, unknown>>) =>
      workTopologyFromProjection(context.projection, {
        workRootTaskId: context.requiredCellText(payload.workRootTaskId, "workRootTaskId"),
      }),
    // 读者的 person id 只来自读绑定(agent 议程读同源),payload 永远不携带身份。
    "repo.works.briefs.read": (payload: Readonly<Record<string, unknown>>, binding?: RepoCellBinding) => {
      const scope = collaboratorScope(payload),
        viewerPersonId = binding?.actor.principal.personId;
      requirePersonalReadScope(binding, scope.scopePersonId ?? scope.filterPersonId);
      return workBriefsFromProjection({
        projection: context.projection,
        ...scope,
        ...(viewerPersonId === undefined ? {} : { viewerPersonId }),
      });
    },
    "repo.workspace.summary.read": () => workspaceSummaryFromProjection(context.projection),
    "repo.workspace.scope.read": (payload, binding) => {
      const scope = collaboratorScope(payload);
      requirePersonalReadScope(binding, scope.scopePersonId ?? scope.filterPersonId);
      return workspaceScopeFromProjection(context.projection, {
        ...scope,
        rootTaskId: context.requiredCellText(payload.rootTaskId, "rootTaskId"),
        ...(payload.limit === undefined ? {} : { limit: Number(payload.limit) }),
        ...(payload.cursor === undefined ? {} : { cursor: String(payload.cursor) }),
      });
    },
    "repo.projection.read": (payload: Readonly<Record<string, unknown>>) => useCaseProjection(payload),
    "repo.entity.actions.explain": explainAuthenticationRequired,
    "repo.vertical.declaration.read": () =>
      buildVerticalDeclarationRead(requireCanonicalVerticalDeclaration(context.projection)),
    "repo.entity.kinds.read": () => {
      const vertical = canonicalVertical(context.projection, context.input.repoId);
      return buildEntityKindCatalog(vertical.contract.artifactKinds, vertical.revision);
    },
    "repo.entity.rows.read": (payload) =>
      readDeclaredEntityRows({
        catalog: buildEntityKindCatalog(
          compiledArtifactKinds(context.projection, context.input.repoId),
          canonicalVertical(context.projection, context.input.repoId).revision,
        ),
        projection: context.projection,
        runtimeInstances: context.input.runtimeInstances ?? (() => []),
        scope: collaboratorScope(payload),
      }),
    "repo.entity.locator.read": (payload: Readonly<Record<string, unknown>>) =>
      readEntityLocator({
        rootDir: context.rootDir,
        locatorKind: context.requiredCellText(payload.locatorKind, "locatorKind"),
        locatorValue: context.requiredCellText(payload.locatorValue, "locatorValue"),
      }),
    "repo.entity.content.read": (payload: Readonly<Record<string, unknown>>) => {
      const contracts = compiledArtifactKinds(context.projection, context.input.repoId),
        kind = resolveEntityReadKind(context.requiredCellText(payload.entityKind, "entityKind"), contracts),
        entityId = context.requiredCellText(payload.entityId, "entityId"),
        current = describeCurrentArtifact(
          context.projection.readArtifactEntityState(kind, entityId),
          context.store,
          contracts,
          kind,
          entityId,
        ),
        contract = contracts.find(({ typeIdentity }) => typeIdentity === kind);
      return readEntityContent({
        rootDir: context.rootDir,
        source:
          contract && current?.descriptor
            ? {
                entityKind: kind,
                contract: contract.entityKindContract as unknown as EntityContentSource["contract"],
                entityId,
                ownedContent: current.ownedContent,
                readContentBlob: (sha256) => context.store.readContentBlob(sha256),
              }
            : null,
        ...(payload.path === undefined ? {} : { requestedPath: context.requiredCellText(payload.path, "path") }),
      });
    },
    "repo.agenda.read": (payload: Readonly<Record<string, unknown>>, binding?: RepoCellBinding) => {
      const { scopePersonId, filterNodeId, ...parameters } = payload;
      requirePersonalReadScope(
        binding,
        scopePersonId === undefined ? undefined : context.requiredCellText(scopePersonId, "scopePersonId"),
      );
      const viewer = binding === undefined ? null : agendaViewerContext(binding);
      return queryRead().agenda({
        ...agendaQueryFromPayload(context, parameters),
        ...(typeof scopePersonId === "string" ? { scopePersonId } : {}),
        ...(filterNodeId === undefined ? {} : { filterNodeId: context.requiredCellText(filterNodeId, "filterNodeId") }),
        ...(viewer === null ? {} : { pinPersonId: viewer.principalId }),
        ...(viewer === null ? {} : viewer),
      });
    },
    "repo.triadic.relationGraph": (payload: Readonly<Record<string, unknown>>) => relationGraphFromPayload(payload),
    "repo.agent.entities.list": () =>
      readAgentEntityGuiProjection({
        kind: "agent-list",
        projection: context.projection,
        ...(context.input.userRoot
          ? { localAgents: readLocalAgentRecords(context.input.userRoot, context.input.repoId) }
          : {}),
      }),
    "repo.agent.entity.read": (payload: Readonly<Record<string, unknown>>) =>
      readAgentEntityGuiProjection({
        kind: "agent-inspect",
        entityId: context.requiredCellText(payload.agentId, "agentId"),
        projection: context.projection,
        ...(context.input.userRoot
          ? { localAgents: readLocalAgentRecords(context.input.userRoot, context.input.repoId) }
          : {}),
      }),
    // The version facets are the same two-hop read the CLI uses: event list → declaration claim →
    // retained content object. They are named reads so the GUI never rebuilds history itself.
    "repo.agent.history.read": (payload: Readonly<Record<string, unknown>>) =>
      readAgentHistory(agentVersionPorts(), {
        agentId: context.requiredCellText(payload.agentId, "agentId"),
        ...(payload.limit === undefined ? {} : { limit: Number(payload.limit) }),
        ...(typeof payload.cursor === "string" ? { cursor: payload.cursor } : {}),
        ...(payload.noSummary === undefined ? {} : { summaries: payload.noSummary !== true }),
      }),
    "repo.agent.version.read": (payload: Readonly<Record<string, unknown>>) =>
      readAgentVersion(agentVersionPorts(), {
        agentId: context.requiredCellText(payload.agentId, "agentId"),
        revision: Number(payload.revision),
      }),
    // A runtime execution credential gets the minimal repository projection; an operator session
    // keeps the GUI's absolute selectable paths.
    "repo.agent.skills.list": (_payload: Readonly<Record<string, unknown>>, binding?: RepoCellBinding) =>
      readAgentSkillsGui(context.rootDir, {
        projection: binding?.executionPrincipal === undefined ? "gui" : "execution",
      }),
    "repo.squad.entities.list": () =>
      readAgentEntityGuiProjection({
        kind: "squad-list",
        projection: context.projection,
      }),
    "repo.squad.entity.read": (payload: Readonly<Record<string, unknown>>) =>
      readAgentEntityGuiProjection({
        kind: "squad-inspect",
        entityId: context.requiredCellText(payload.squadId, "squadId"),
        projection: context.projection,
      }),
    "repo.squad.runs.list": (payload: Readonly<Record<string, unknown>>) =>
      makeSquadCanonicalReader({
        projection: context.projection,
        readResult: (ref) => readCanonicalRuntimeResult(context.store, ref),
      }).list(payload),
    "repo.squad.run.read": (payload: Readonly<Record<string, unknown>>) =>
      makeSquadCanonicalReader({
        projection: context.projection,
        readResult: (ref) => readCanonicalRuntimeResult(context.store, ref),
      }).read(context.requiredCellText(payload.squadRunId, "squadRunId")),
    "repo.decisions.list": (payload: Readonly<Record<string, unknown>>, binding?: RepoCellBinding) =>
      decisionListFromPayload(payload, binding),
    "repo.tasks.completion.read": (payload, binding?: RepoCellBinding) => {
      const read = readTaskCompletion(
        context.projection,
        context.requiredCellText(payload.taskId, "taskId"),
        context.rootDir,
        binding?.actor,
      );
      if (read.deferredDelivery)
        recordReadWorkerDeferredDelivery({ kind: "task-completion", ...read.deferredDelivery });
      return read.completion;
    },
    "repo.tasks.runtimeContext.read": (payload) =>
      readTaskRuntimeContext(
        context.rootDir,
        context.projection,
        context.requiredCellText(payload.taskId, "taskId"),
        typeof payload.excludeDispatchId === "string" ? payload.excludeDispatchId : null,
      ),
    "repo.tasks.document.read": (payload) => readProjectedDocument(context, payload),
    "repo.tasks.documents.list": (payload) => listProjectedTaskDocuments(context.rootDir, context.projection, payload),
    "repo.tasks.submissionArtifacts.read": (payload) =>
      readTaskSubmissionArtifacts(
        { projection: context.projection, store: context.store, cellCodedError: context.cellCodedError },
        {
          taskId: context.requiredCellText(payload.taskId, "taskId"),
          ...(typeof payload.path === "string" ? { path: payload.path } : {}),
        },
      ),
    "repo.tasks.deliveryDiff.read": (payload) =>
      readTaskDeliveryDiff(context.rootDir, context.projection, context.requiredCellText(payload.taskId, "taskId")),
    "repo.artifacts.list": (payload) =>
      readArtifactsGui(
        {
          projection: { readArtifactTimelinePage: context.projection.readArtifactTimelinePage },
          input: { repoId: context.input.repoId },
        },
        payload,
        collaboratorScope(payload),
      ),
    "repo.agentRuntime.overview": (payload) => context.runtimeReads.overview(payload),
    "repo.agentRuntime.sessions.read": (payload) => context.runtimeReads.session(payload),
    "repo.agentRuntime.events.read": (payload) => context.runtimeReads.events(payload),
    ...agentRuntimeTokenUsageReadHandlers(context),
    "repo.task.dispatches": (payload: Readonly<Record<string, unknown>>) =>
      readTaskDispatches({
        projection: context.projection,
        rootDir: context.rootDir,
        now: context.now,
        ...taskDispatchesPayloadFromCell(context, payload),
      }),
  } satisfies DaemonGuiReadHandlers;
  function collaboratorScope(payload: Readonly<Record<string, unknown>>) {
    const text = (field: "scopePersonId" | "filterPersonId" | "filterNodeId") =>
      payload[field] === undefined ? undefined : context.requiredCellText(payload[field], field);
    return {
      scopePersonId: text("scopePersonId"),
      filterPersonId: text("filterPersonId"),
      filterNodeId: text("filterNodeId"),
    };
  }
  function requirePersonalReadScope(binding: RepoCellBinding | undefined, personId: string | undefined) {
    if (
      personId !== undefined &&
      personId !== binding?.actor.principal.personId &&
      personId !== binding?.personalReadScope?.personId
    )
      throw context.cellCodedError(
        "authorization_denied",
        "Cross-member personal reads require repository administration.",
      );
  }
  function collaboratorInvolvement(payload: Readonly<Record<string, unknown>>, binding?: RepoCellBinding) {
    const scope = collaboratorScope(payload);
    requirePersonalReadScope(binding, scope.scopePersonId ?? scope.filterPersonId);
    return {
      ...scope,
      viewerPersonId: binding?.actor.principal.personId,
      involvement: payload.involvement === "mine" ? ("mine" as const) : ("all" as const),
    };
  }
  function decisionListFromPayload(
    payload: Readonly<Record<string, unknown>>,
    binding?: RepoCellBinding,
  ): DaemonDecisionListResult {
    if (
      Object.keys(payload).some(
        (field) =>
          !["projection", "state", "involvement", "scopePersonId", "filterPersonId", "filterNodeId"].includes(field),
      ) ||
      (payload.projection !== undefined && payload.projection !== "summary" && payload.projection !== "full") ||
      (payload.state !== undefined &&
        (typeof payload.state !== "string" || !(decisionStateWords as readonly string[]).includes(payload.state)))
    )
      throw context.cellCodedError("invalid_command", "Decision list projection or state filter is invalid.");
    const read = readCollaboratorDecisions(context.projection, {
      ...collaboratorInvolvement(payload, binding),
      withBody: payload.projection !== "summary",
      ...(typeof payload.state === "string" ? { state: payload.state as DecisionProjectionRow["state"] } : {}),
    });
    if (payload.projection === "summary")
      return {
        ok: true,
        projection: "summary",
        decisions: read.decisions.map(decisionReviewSummaryRow),
        warnings: [],
      };
    {
      const decisions = decisionFullListRows({
        rootDir: context.rootDir,
        projection: context.projection,
        decisions: read.decisions,
        requirement: context.settings.readRepository().decisionReviewRequirement,
      });
      const reviewedIds = decisions.flatMap(({ reviewDispatches, decisionId }) =>
        reviewDispatches.length === 0 ? [] : [decisionId],
      );
      const dispatchEvents =
        reviewedIds.length === 0 ? [] : context.projection.readRuntimeDispatchesByDecisions(reviewedIds);
      const attributionById = new Map(
        dispatchEvents.map(
          (event) => [event.payload.dispatchId, dispatchAttribution(context.projection, event)] as const,
        ),
      );
      return {
        ok: true,
        ...(payload.projection === "full" ? { projection: "full" as const } : {}),
        decisions: decisions.map((row) => ({
          ...row,
          reviewDispatches: row.reviewDispatches.map((dispatch) => ({
            ...dispatch,
            ...attributionById.get(dispatch.dispatchId),
          })),
        })),
        warnings: [],
      };
    }
  }
  // Read handlers synchronously observe the current committed projection cut. Writes publish and
  // apply their new cut without yielding; long asynchronous preparation (for example a vertical
  // script) happens before publication. A read can therefore see the complete cut before or after
  // a write, never its partial state, without waiting behind the write tail.
  const readNow: RepoCellSynchronousRead[typeof repoCellSynchronousRead] = (method, payload = {}, binding) => {
    if (context.state !== "attached") throw context.cellCodedError("repo_unavailable", context.latched());
    if (method === "repo.entity.actions.explain") {
      const { executor, ...request } = payload,
        verified = bindVerifiedExecutorClaim({
          action: { kind: "entity-action-explain", executor },
          binding: binding ?? explainAuthenticationRequired(),
          projection: context.projection,
          now: context.now(),
        });
      return readTaskActionExplanation(
        {
          projection: context.projection,
          binding: verified.binding,
          rootDir: context.rootDir,
          repoId: context.input.repoId,
          now: context.now,
        },
        request,
      ) as DaemonGuiReadResultMap[typeof method];
    }
    return context.dispatchRead(readHandlers, method, payload, binding) as DaemonGuiReadResultMap[typeof method];
  };
  const read: RepoCell["read"] = async (method, payload = {}, binding) => {
    const result = readNow(method, payload, binding);
    if (method === "repo.decisions.list") {
      return (await completeDecisionListReadiness(
        context.input.repoId,
        context.rootDir,
        result as DaemonDecisionListResult,
      )) as DaemonGuiReadResultMap[typeof method];
    }
    return result;
  };
  /**
   * The single serving point for every named use-case projection. Selector admission happens once,
   * in `admitUseCaseProjectionSelector`, so an unknown name, an inadmissible facet and a smuggled
   * field all fail closed here instead of being honoured by one layer and dropped by the next.
   * The inner projection shapes are unchanged from the reads they replaced (CH4: the boundary is
   * authority and visibility, not field renaming), and `inputs` is derived from the kind registry.
   */
  function useCaseProjection(payload: Readonly<Record<string, unknown>>): DaemonUseCaseProjectionResult {
    const admitted = admitUseCaseProjectionSelector(payload);
    if (typeof admitted === "string") throw context.cellCodedError("invalid_command", admitted);
    const { name, facet } = admitted;
    // `name` and `facet` route the projection; they are not part of any inner read's selector, so
    // they are stripped before delegation. Leaving them on would trip the inner reads' own closed
    // field checks — one of which (agent-runtime-read.ts) is a fifth copy of the same vocabulary.
    const { name: _name, facet: _facet, ...selector } = payload;
    const envelope = {
      schema: "daemon.use-case-projection/v1" as const,
      ok: true as const,
      name,
      facet,
      version: 1,
      inputs: deriveUseCaseProjectionInputs(name),
    };
    if (name === "schedule-plane") {
      const scope = collaboratorScope(selector);
      const selected =
        scope.scopePersonId || scope.filterPersonId || scope.filterNodeId
          ? readCollaboratorSchedules(context.projection, scope)
          : undefined;
      return { ...envelope, projection: readSchedulesGui(context, selected) };
    }
    if (name === "schedule-run-history")
      return {
        ...envelope,
        projection: readScheduleRuns(
          context,
          context.requiredCellText(selector.scheduleId, "scheduleId"),
          selector.limit === undefined ? 50 : Number(selector.limit),
        ),
      };
    if (facet === "members") return { ...envelope, projection: context.runtimeReads.sessionGroupMembers(selector) };
    return { ...envelope, projection: context.runtimeReads.sessionGroups(selector) };
  }
  function taskListQueryFromAction(action: RepoTaskAction): TaskProjectionListQuery {
    return taskListQueryFromPayload(action, context.cellCodedError);
  }
  function relationQueryFromAction(action: RepoTaskAction) {
    const common = queryPayloadFacets(
      {
        ...action,
        ...(action.state === undefined ? {} : { status: action.state }),
      },
      "repo.triadic.relationGraph",
    );
    return {
      ...(typeof action.entity === "string" ? { entity: action.entity } : {}),
      ...(typeof action.source === "string" ? { source: action.source } : {}),
      ...(typeof action.target === "string" ? { target: action.target } : {}),
      ...(typeof action.relationType === "string" ? { relationType: action.relationType } : {}),
      ...(typeof action.state === "string" ? { state: action.state } : {}),
      ...(typeof action.freshness === "string"
        ? { freshness: action.freshness as "current" | "suspect" | "orphaned" }
        : {}),
      ...(common.updatedAfter ? { updatedAfter: common.updatedAfter } : {}),
      ...(common.updatedBefore ? { updatedBefore: common.updatedBefore } : {}),
      ...(common.limit === undefined ? {} : { limit: common.limit }),
      ...(common.cursor ? { cursor: common.cursor } : {}),
    };
  }
  function relationGraphFromPayload(
    payload: Readonly<Record<string, unknown>>,
  ): DaemonGuiReadResultMap["repo.triadic.relationGraph"] {
    if (payload.entity !== undefined && payload.hops === undefined) {
      const entity = payload.entity;
      if (
        typeof entity !== "string" ||
        !entity ||
        Object.keys(payload).some((field) => !["entity", "status", "limit", "cursor"].includes(field))
      )
        throw context.cellCodedError("invalid_command", "Relation entity page selectors are invalid.");
      const common = queryPayloadFacets(payload, "repo.triadic.relationGraph");
      return queryRead().relationGraphPage({
        entity,
        ...(common.status ? { state: common.status } : {}),
        // An entity page is always bounded: omitting the window keeps the same 500-row page
        // width the unparameterized read uses, never an unbounded slice of the entity's edges.
        limit: common.limit ?? 500,
        ...(common.cursor ? { cursor: common.cursor } : {}),
      });
    }
    if (payload.entity !== undefined || payload.hops !== undefined) {
      const hops = payload.hops;
      if (
        typeof payload.entity !== "string" ||
        !payload.entity ||
        typeof hops !== "object" ||
        hops === null ||
        Array.isArray(hops)
      )
        throw context.cellCodedError("invalid_command", "Relation neighborhood requires entity and hops.");
      const value = hops as Readonly<Record<string, unknown>>,
        types = value.relationTypes;
      if (
        Object.keys(payload).some((field) => !["entity", "hops", "status"].includes(field)) ||
        Object.keys(value).some((field) => !["direction", "relationTypes", "maxDepth", "maxNodes"].includes(field)) ||
        !["outgoing", "incoming", "both"].includes(String(value.direction)) ||
        !Array.isArray(types) ||
        types.length === 0 ||
        types.some((type) => !relationTypes.includes(String(type) as (typeof relationTypes)[number])) ||
        !Number.isSafeInteger(value.maxDepth) ||
        Number(value.maxDepth) < 1 ||
        Number(value.maxDepth) > 4_096 ||
        !Number.isSafeInteger(value.maxNodes) ||
        Number(value.maxNodes) < 1 ||
        Number(value.maxNodes) > 10_000 ||
        (payload.status !== undefined &&
          !relationStates.includes(String(payload.status) as (typeof relationStates)[number]))
      )
        throw context.cellCodedError("invalid_command", "Relation neighborhood selectors are invalid.");
      return queryRead().relationGraphNeighborhood({
        seed: payload.entity,
        direction: value.direction as "outgoing" | "incoming" | "both",
        relationTypes: types as (typeof relationTypes)[number][],
        maxDepth: Number(value.maxDepth),
        maxNodes: Number(value.maxNodes),
        ...(payload.status === undefined ? {} : { state: payload.status as "active" | "retired" }),
      });
    }
    if (
      payload.facet !== undefined ||
      payload.relationType !== undefined ||
      payload.state !== undefined ||
      payload.direction !== undefined
    ) {
      const facet = payload.facet;
      if (
        !["edges", "facts", "coverageRows", "runtimeEdges"].includes(String(facet)) ||
        Object.keys(payload).some((field) =>
          facet === "edges"
            ? !["facet", "relationType", "state", "direction", "limit", "cursor"].includes(field)
            : facet === "facts"
              ? !["facet", "limit", "cursor"].includes(field)
              : field !== "facet",
        ) ||
        (payload.relationType !== undefined && (typeof payload.relationType !== "string" || !payload.relationType)) ||
        (payload.state !== undefined &&
          !relationStates.includes(String(payload.state) as (typeof relationStates)[number])) ||
        (payload.direction !== undefined &&
          !relationDirections.includes(String(payload.direction) as (typeof relationDirections)[number]))
      )
        throw context.cellCodedError("invalid_command", "Relation graph facet selectors are invalid.");
      queryPayloadFacets(payload, "repo.triadic.relationGraph");
      return queryRead().relationGraphFacet(payload as DaemonRelationGraphFacetPayload);
    }
    const common = queryPayloadFacets(payload, "repo.triadic.relationGraph");
    if (!common.explicit)
      return queryRead().relationGraphPage({ limit: storageReadPolicy.defaultValue.pageSizes.standard });
    return queryRead().relationGraphPage({
      ...(common.status ? { state: common.status } : {}),
      ...(common.updatedAfter ? { updatedAfter: common.updatedAfter } : {}),
      ...(common.updatedBefore ? { updatedBefore: common.updatedBefore } : {}),
      ...(common.limit === undefined ? {} : { limit: common.limit }),
      ...(common.cursor ? { cursor: common.cursor } : {}),
    });
  }
  function queryPayloadFacets(
    payload: Readonly<Record<string, unknown>>,
    method: "repo.tasks.list" | "repo.triadic.relationGraph",
  ) {
    return sharedQueryPayloadFacets(payload, method, context.cellCodedError);
  }
  // The wide task queries live in task-query-read.ts so the daemon and the scale
  // harness share one real read implementation; the closeout/blocking domain
  // judgments stay consumed by the RepoCell composition root.
  const queryRead = () =>
    makeTaskQueryReadModel({
      rootDir: context.rootDir,
      projection: context.projection,
      readPinnedEntities: context.projection.listPinnedEntities,
      judgments: repoCellTaskQueryJudgmentsFor(context.projection),
    });
  Object.assign(context.extracted, { taskListQueryFromAction, queryRead, relationQueryFromAction });
  // The runtime publication turn verifies any executor claim before it authorizes and executes.
  const prepareCausalGitHistory = (spawn: JsonObject) =>
    context.state === "attached" ? context.runtimeSpawner.prepareCausalGitHistory?.(spawn) : undefined;
  const spawnRuntime: RepoCell["spawnRuntime"] = async (payload, binding, queueObservation, onExecutionStart) => {
    const { executor: _claim, ...spawn } = payload;
    // A dry-run preview is a read projection: it must not enter the publication
    // turn, acquire a lease, or append a dispatch event.
    if (spawn.dryRun === true) {
      const causalGitHistory = await prepareCausalGitHistory(spawn);
      return context.runtimeSpawner.spawn(spawn, binding, null, false, { causalGitHistory });
    }
    // A task dispatch's worktree checkout, workspace progress, and reverse-trace Git snapshot finish
    // before the dispatch enters the single-writer queue (dec_9979850C7CE87C17271D78E4D1 CH1).
    const worktree = await context.runtimeSpawner.prepareWorktree(spawn);
    const authoredTask = worktree === null && typeof spawn.taskId === "string" ? spawn.taskId : null;
    if (authoredTask !== null) {
      await settleAuthoredMaterialization(context.store, "spawn runtime");
      requireTaskPackageMaterialization(context, authoredTask);
    }
    const progress = await context.runtimeSpawner.prepareProgress(spawn, worktree);
    const causalGitHistory = await prepareCausalGitHistory(spawn);
    return enqueueRuntimePublication(
      context,
      "runtime-run",
      {
        kind: "runtime-spawn",
        ...payload,
        executionRuntimeIngress: { kind: "runtime-run", ...payload },
      },
      binding,
      (authorizedBinding) => {
        if (authoredTask !== null) requireTaskPackageMaterialization(context, authoredTask);
        // Once the coordinator's direct-child spawn is authorized above, the spawned child owns
        // its own daemon-managed lifecycle without inheriting the parent coordinator's credential.
        const childDispatchBinding =
          authorizedBinding.executionPrincipal?.role === "coordinator"
            ? {
                ...authorizedBinding,
                executionPrincipal: undefined,
                actor: { principal: authorizedBinding.actor.principal, executor: null },
              }
            : authorizedBinding;
        return context.runtimeSpawner.spawnTask(
          spawn,
          childDispatchBinding,
          worktree,
          context.projection,
          progress,
          causalGitHistory,
        );
      },
      queueObservation,
      onExecutionStart,
    );
  };
  const spawnCenterReview: RepoCell["spawnCenterReview"] = async (
    payload,
    binding,
    queueObservation,
    onExecutionStart,
  ) => {
    const admission = admitRepoMode(context.mode, commandDescriptorForAction("runtime-run"), binding.source);
    if (!admission.ok) throw context.cellCodedError(admission.code, admission.nextAction);
    const { executor: _claim, ...spawn } = payload;
    // Fetch the pinned review commit, check out its immutable worktree, and settle/collect workspace
    // inputs before entering the single-writer queue (dec_9979850C7CE87C17271D78E4D1 CH1).
    const fallback = await prepareCenterReviewFallback(context.extracted, spawn, binding),
      worktree = await context.runtimeSpawner.prepareWorktree(spawn, fallback.commitSha);
    if (worktree === null && fallback.commitSha !== null)
      throw context.cellCodedError("review_checkout_commit_unavailable", "Center review requires a pinned checkout.");
    const authoredTask = worktree === null && typeof spawn.taskId === "string" ? spawn.taskId : null;
    if (authoredTask !== null) {
      await settleAuthoredMaterialization(context.store, "spawn runtime");
      requireTaskPackageMaterialization(context, authoredTask);
    }
    const progress = await context.runtimeSpawner.prepareProgress(spawn, worktree),
      causalGitHistory = await prepareCausalGitHistory(spawn);
    return enqueueRuntimePublication(
      context,
      "runtime-run",
      { kind: "runtime-spawn", ...payload, executionRuntimeIngress: { kind: "runtime-run", ...payload } },
      binding,
      (authorizedBinding) => {
        fallback.recheckReviewCut();
        if (authoredTask !== null) requireTaskPackageMaterialization(context, authoredTask);
        return context.runtimeSpawner.spawnTask(
          spawn,
          authorizedBinding,
          worktree,
          context.projection,
          progress,
          causalGitHistory,
        );
      },
      queueObservation,
      onExecutionStart,
    );
  };
  const handoffRuntime: RepoCell["handoffRuntime"] = (payload, binding, queueObservation, onExecutionStart) =>
    runRuntimeHandoff({
      readDispatchLifecycle: (query) => context.projection.readDispatchLifecycle(query),
      rootDir: context.rootDir,
      payload,
      command: async (action, body) => {
        let candidate;
        if (body) {
          const ref = `doc-sync-claims/handoff_${randomUUID()}`;
          writeFileDurably(path.join(resolveHarnessLayout(context.rootDir).localRoot, ref), body, 0o600);
          candidate = { ref, size: body.byteLength, sha256: sha256Bytes(body), mediaType: "application/x-ndjson" };
        }
        try {
          return (await run(
            { ...action, ...(candidate ? { candidate } : {}) } as RepoTaskAction,
            binding,
            undefined,
            onExecutionStart,
            queueObservation,
          )) as unknown as JsonObject;
        } finally {
          if (candidate) removeFileDurably(path.join(resolveHarnessLayout(context.rootDir).localRoot, candidate.ref));
        }
      },
      spawn: async (checkpoint, spawn, rollout) => {
        const worktree = await context.runtimeSpawner.prepareWorktree({
            taskId: checkpoint.taskId,
            acceptedCommit: checkpoint.commit,
          }),
          causalGitHistory = await prepareCausalGitHistory({ ...spawn, taskId: checkpoint.taskId });
        return enqueueRuntimePublication(
          context,
          "runtime-handoff-claim",
          { kind: "runtime-handoff-claim", dispatchId: checkpoint.dispatchId },
          binding,
          (authorized) =>
            context.runtimeSpawner.spawnHandoff(checkpoint, spawn, authorized, worktree, rollout, causalGitHistory),
          queueObservation,
          onExecutionStart,
        );
      },
    });
  const enqueueControlWithRecoveryWait = async (
    commandKind: "runtime-cancel" | "runtime-steer",
    payload: JsonObject & { readonly runtimeSessionId?: string; readonly ruling?: unknown },
    binding: RepoCellBinding,
    execute: (authorizedBinding: RepoCellBinding) => JsonObject | Promise<JsonObject>,
    queueObservation?: RepoCellQueueObservation,
    onExecutionStart?: () => void,
  ): Promise<JsonObject> => {
    const runtimeSessionId = typeof payload.runtimeSessionId === "string" ? payload.runtimeSessionId : undefined;
    if (
      runtimeSessionId &&
      payload.ruling === undefined &&
      !context.runtimeSpawner.isRuntimeActive(runtimeSessionId) &&
      typeof context.runtimeSpawner.awaitInFlightRecovery === "function"
    ) {
      await context.runtimeSpawner.awaitInFlightRecovery(runtimeSessionId);
    }
    let executionStarted = false;
    const notifyExecutionStart = onExecutionStart
      ? () => {
          if (executionStarted) return;
          executionStarted = true;
          onExecutionStart();
        }
      : undefined;
    const runQueued = (initialAttempt: boolean) =>
      enqueueRuntimePublication(
        context,
        commandKind,
        { kind: commandKind, ...payload } as RepoTaskAction,
        binding,
        execute,
        initialAttempt ? queueObservation : undefined,
        notifyExecutionStart,
      );
    try {
      return await runQueued(true);
    } catch (error) {
      // If background startup recovery started after the initial check and threw
      // runtime_recovery_pending to avoid deadlocking the writer queue, finish waiting
      // outside the queue and retry once.
      if (
        (error as { code?: string })?.code === "runtime_recovery_pending" &&
        typeof context.runtimeSpawner.awaitInFlightRecovery === "function" &&
        (await context.runtimeSpawner.awaitInFlightRecovery(runtimeSessionId))
      ) {
        return await runQueued(false);
      }
      throw error;
    }
  };
  const cancelRuntime: RepoCell["cancelRuntime"] = async (payload, binding, queueObservation, onExecutionStart) => {
    const { executor: _claim, ...cancel } = payload;
    return enqueueControlWithRecoveryWait(
      "runtime-cancel",
      payload,
      binding,
      (authorizedBinding) => {
        const controlBinding =
          authorizedBinding.executionPrincipal?.role === "coordinator"
            ? { ...authorizedBinding, executionPrincipal: undefined }
            : authorizedBinding;
        return context.runtimeSpawner.cancel(cancel, controlBinding);
      },
      queueObservation,
      onExecutionStart,
    );
  };
  const steerRuntime: RepoCell["steerRuntime"] = async (payload, binding, queueObservation, onExecutionStart) =>
    enqueueControlWithRecoveryWait(
      "runtime-steer",
      payload,
      binding,
      (authorizedBinding) => {
        const controlBinding =
          authorizedBinding.executionPrincipal?.role === "coordinator"
            ? { ...authorizedBinding, executionPrincipal: undefined }
            : authorizedBinding;
        return context.runtimeSpawner.steer(payload, controlBinding);
      },
      queueObservation,
      onExecutionStart,
    );
  const runtimeIngress: RepoCell["runtimeIngress"] = async (action, binding, queueObservation, onExecutionStart) => {
    const settlementRuntimeSessionId =
      action.kind === "archive"
        ? action.archive.runtimeSessionId
        : action.type === "runtime_session_exited" || action.type === "runtime_session_outcome_observed"
          ? action.payload.runtimeSessionId
          : null;
    if (typeof settlementRuntimeSessionId === "string")
      binding = {
        ...binding,
        actor: {
          principal: binding.actor.principal,
          executor: { kind: "agent", id: `runtime-session:${settlementRuntimeSessionId}` },
        },
      };
    if (
      context.state === "attached" &&
      action.kind === "event" &&
      action.type === "runtime_session_outcome_observed" &&
      !binding.executionPrincipal &&
      admitRepoMode(context.mode, commandDescriptorForAction("runtime-run"), binding.source).ok
    ) {
      const preparedRuntimeSettlement = await prepareRuntimeSettlement(context.extracted, action, binding);
      if (preparedRuntimeSettlement) binding = { ...binding, preparedRuntimeSettlement };
    }
    const policyAction =
      action.kind === "archive"
        ? {
            kind: "runtime-run",
            taskId: action.archive.taskId,
            executionId: action.archive.executionId,
            runtimeSessionId: action.archive.runtimeSessionId,
            executionRuntimeIngress: action,
          }
        : { ...action, kind: "runtime-run", executionRuntimeIngress: action };
    const executeRuntimeIngress = async (authorizedBinding: RepoCellBinding): Promise<JsonObject> => {
      const runtimeSessionId =
        action.kind === "archive" ? action.archive.runtimeSessionId : action.payload.runtimeSessionId;
      const remote = typeof authorizedBinding.source === "object" && authorizedBinding.source.kind === "node",
        settlement =
          action.kind === "archive" ||
          (runtimeSessionActionIds.includes(action.type as never) &&
            action.type !== "runtime_session_started" &&
            action.type !== "runtime_session_cancelled");
      const dispatch =
        remote && settlement && typeof runtimeSessionId === "string"
          ? context.projection.readRuntimeDispatch(runtimeSessionId)
          : null;
      if (remote && (dispatch?.payload.taskId || dispatch?.payload.reviewTarget?.kind === "decision")) {
        const centerAuthority = authorizedBinding.identityAuthorization?.center;
        if (!centerAuthority)
          throw context.cellCodedError("execution_credential_rejected", "Execution authority is unavailable.");
        // Host/owner exit & archive settlement for an admitted dispatch must continue even after
        // the 12h live-worker executionPrincipal TTL expires or after a center restart clears the
        // in-memory capability token store; worker-bearing calls still fail closed.
        const hostSettlement = !authorizedBinding.executionPrincipal;
        const hostSettlementFallback =
          hostSettlement &&
          typeof dispatch.source === "object" &&
          dispatch.source.kind === "node" &&
          dispatch.source.nodeId === authorizedBinding.source.nodeId
            ? executionPrincipalForDispatch({
                dispatch,
                repoId: context.input.repoId,
                projection: context.projection,
                expiresAt: dispatchSettlementExpiresAt(dispatch.occurredAt, context.now()),
              })
            : null;
        const center = await centerAuthority();
        const principal = await readRuntimeExecutionPrincipal(center, dispatch.payload.dispatchId, undefined, {
          hostSettlement,
          ...(hostSettlementFallback ? { hostSettlementFallback } : {}),
        });
        if (principal.repoId !== context.input.repoId)
          throw context.cellCodedError("execution_credential_rejected", "Execution belongs to another repository.");
        requireCurrentExecutionScope({
          action: policyAction,
          binding: { ...authorizedBinding, executionPrincipal: principal },
          projection: context.projection,
          now: context.now(),
          ...(hostSettlement ? { hostSettlement } : {}),
        });
      }
      if (
        action.kind === "event" &&
        (runtimeSessionActionIds.includes(action.type as never) ||
          (action.type === "runtime_dispatch_requested" && action.dispatchContext?.launchGeneration !== undefined))
      ) {
        const receipt =
          action.type === "runtime_dispatch_requested"
            ? context.appendAuxiliaryRuntimeIngress(action, authorizedBinding)
            : await commitRuntimeSessionAction(context.extracted, action, authorizedBinding);
        const dispatch =
            (action.type === "runtime_session_started" || action.type === "runtime_dispatch_requested") &&
            typeof action.payload.runtimeSessionId === "string"
              ? context.projection.readRuntimeDispatch(action.payload.runtimeSessionId)
              : null,
          executionRole = dispatch ? executionRoleForDispatch(dispatch) : null;
        const activeLeaseFence =
          dispatch?.payload.taskId && (executionRole === "implementation" || executionRole === "coordinator")
            ? activeTaskClaimFence(context.projection.currentLease(dispatch.payload.taskId))
            : null;
        const activeWriterEpoch =
          authorizedBinding.writerEpoch ??
          authorizedBinding.writerEpochFence?.epoch ??
          context.activeWriterEpochFenceDescriptor?.epoch ??
          null;
        const execution: RuntimeExecutionPrincipal | null =
          receipt.outcome === "applied" &&
          dispatch &&
          typeof authorizedBinding.source === "object" &&
          authorizedBinding.source.kind === "node" &&
          authorizedBinding.identityAuthorization?.center
            ? executionPrincipalForDispatch({
                dispatch,
                repoId: context.input.repoId,
                projection: context.projection,
                expiresAt: new Date(Date.parse(context.now()) + runtimeExecutionLifetimeMs).toISOString(),
                claimFence: activeLeaseFence,
                writerEpoch: activeWriterEpoch,
              })
            : null;
        if (execution)
          requireCurrentExecutionScope({
            action: execution.taskId
              ? { kind: "task-show", taskId: execution.taskId }
              : execution.reviewDecisionId
                ? { kind: "decision-show", decisionId: execution.reviewDecisionId }
                : { kind: "runtime-status" },
            binding: { ...authorizedBinding, actor: runtimeExecutionActor(execution), executionPrincipal: execution },
            projection: context.projection,
            now: context.now(),
          });
        const executionCredential = execution
          ? await issueRuntimeExecutionCredential(await authorizedBinding.identityAuthorization!.center!(), execution)
          : undefined;
        return {
          schema: "command-receipt/v2",
          ok: receipt.outcome === "applied" || receipt.outcome === "no_changes",
          command: "runtime-ingress",
          ...receipt,
          ...(executionCredential
            ? {
                executionCredential,
                executionExpiresAt: execution!.expiresAt,
                executionPrincipalId: execution!.personId,
                executionSurfaces: execution!.surfaces ?? [],
              }
            : {}),
        } as unknown as JsonObject;
      }
      return context.appendAuxiliaryRuntimeIngress(action, authorizedBinding);
    };
    return enqueueRuntimePublication(
      context,
      "runtime-run",
      policyAction,
      binding,
      async (authorizedBinding) => {
        // Only a remote launch can need compensation for a failed admission reply.
        if (
          action.kind !== "event" ||
          action.type !== "runtime_dispatch_requested" ||
          action.dispatchContext?.launchGeneration === undefined ||
          typeof authorizedBinding.source !== "object" ||
          authorizedBinding.source.kind !== "node"
        )
          return executeRuntimeIngress(authorizedBinding);
        const before = context.store.readEvent(action.opId);
        try {
          return await executeRuntimeIngress(authorizedBinding);
        } catch (error) {
          const accepted = !before && context.store.readEvent(action.opId);
          if (
            accepted &&
            accepted.schema === "agent-runtime-event/v1" &&
            accepted.type === "runtime_dispatch_requested"
          )
            await settleUnlaunchedRuntimeSession(context.extracted, accepted.payload, action.opId, authorizedBinding);
          throw error;
        }
      },
      queueObservation,
      onExecutionStart,
    );
  };
  let builtinTail: Promise<void> = Promise.resolve();
  const continueBuiltin = (action: RepoTaskAction, binding: RepoCellBinding, receipt: WriteReceipt) => {
    if (action.kind !== "schedule-run-now" || receipt.outcome !== "applied") return Promise.resolve(receipt);
    const schedule = (receipt as WriteReceipt & { readonly schedule?: ScheduleV1 }).schedule,
      active = schedule?.status.activeRun;
    if (schedule?.spec.target.kind !== "builtin" || !active) return Promise.resolve(receipt);
    const running = builtinRuns.get(active.claimFence);
    if (running) return action.scheduledFor === undefined ? running : Promise.resolve(receipt);
    const builtinCommand = `builtin:${schedule.spec.target.builtinId}`,
      writerFence = binding.withWriterEpochFence ?? context.activeWriterEpochFence,
      writerDescriptor = binding.writerEpochFence ?? context.activeWriterEpochFenceDescriptor;
    const executorCell: BuiltinExecutorCell = {
      rootDir: context.rootDir,
      now: context.now,
      backupExecutionLimitMs: context.settings.read().storage.backupExecutionLimitMs,
      runSnapshot: async <T>(work: () => T | PromiseLike<T>): Promise<T> => {
        await settleAuthoredMaterialization(context.store, "capture backup");
        context.queueDepth += 1;
        const snapshot = chainRepoCellWrite(
          context.tail,
          async () => {
            if (context.state !== "attached") throw context.cellCodedError("repo_unavailable", context.latched());
            assertCurrentWriter(context.activeWriter, context.writerToken, context.input.repoId);
            const current = context.projection.getEntity("schedule", schedule.scheduleId)?.value as
              | ScheduleV1
              | undefined;
            if (current?.status.activeRun?.claimFence !== active.claimFence)
              throw context.cellCodedError("schedule_claim_stale", "Builtin occurrence claim is no longer current.");
            if (writerDescriptor) assertWriterEpochFenceDescriptor(writerDescriptor);
            const materialization = context.store.materializationHealth();
            if (materialization.state !== "ok" || materialization.pendingWalEvents !== 0)
              throw context.cellCodedError(
                "materialization_failed",
                "The authored backup cut changed during preparation. Retry after Git publication settles.",
              );
            // Each canonical append owns its epoch transaction; nesting an outer epoch
            // transaction here would reject a valid append. Bind this executor's fence
            // to the store for the synchronous accept turn, not another command's fence.
            const previousFence = context.activeWriterEpochFence,
              previousDescriptor = context.activeWriterEpochFenceDescriptor;
            context.activeWriterEpochFence = writerFence;
            context.activeWriterEpochFenceDescriptor = writerDescriptor;
            try {
              return work();
            } finally {
              context.activeWriterEpochFence = previousFence;
              context.activeWriterEpochFenceDescriptor = previousDescriptor;
            }
          },
          {
            queue: context.writeQueue,
            onDequeued: () => {
              context.queueDepth -= 1;
            },
            label: { command: builtinCommand, requestId: null },
          },
        );
        context.tail = snapshot.then(
          () => undefined,
          () => undefined,
        );
        return snapshot;
      },
    };
    const pending = (schedule.spec.target.builtinId === "ledger-backup" ? builtinTail : Promise.resolve())
      .then(() =>
        executeBuiltinScheduleOccurrence({
          cell: executorCell,
          schedule,
          idempotencyKey: String(action.idempotencyKey ?? `builtin:${active.claimFence}`),
          binding,
          runInternal: async (settlement, actor) => run(settlement, await context.onlineBinding(actor)),
        }),
      )
      .finally(() => {
        builtinRuns.delete(active.claimFence);
      });
    builtinRuns.set(active.claimFence, pending);
    if (schedule.spec.target.builtinId === "ledger-backup")
      builtinTail = pending.then(
        () => undefined,
        () => undefined,
      );
    // Automatic admission finishes at the claim; executor completion must not hold
    // the scheduler tail. Explicit run-now / CI pull still await their result.
    if (action.scheduledFor !== undefined) {
      // The executor reports original settlement failures before rejection. Observe
      // completion here without creating a second error or substitute receipt.
      void Promise.allSettled([pending]);
      return Promise.resolve(receipt);
    }
    return pending;
  };
  const runCommand: RepoCell["run"] = async (action, binding, signal, onExecutionStart, queueObservation) => {
    const receipt = await run(action, binding, signal, onExecutionStart, queueObservation);
    const completed = await continueBuiltin(action, binding, receipt);
    return settleWriteReceipt(context, action, completed, signal, (read) =>
      withPgReadSnapshot(context.input.repoId, read),
    );
  };
  const close = async () => {
    if (context.state === "closed") return;
    // Terminates because builtinRuns only shrinks while close waits: every entry removes itself
    // at settlement, and a new entry needs a schedule-run-now claim the closing owner no longer
    // issues.
    while (builtinRuns.size > 0) await Promise.allSettled([...builtinRuns.values()]);
    await context.runtimeSpawner.stopPendingSpawns();
    closeFleetMirrorCaches();
    context.state = "closed";
    await context.runtimeSpawner.close();
    context.runtimeStream.close();
    await context.presetProcess.close();
    if (context.drainBackgroundWork) await context.drainBackgroundWork();
    else await context.tail;
    await context.runtimeSpawner.close();
    try {
      await context.store.drain();
    } finally {
      context.replica.close();
      context.projection.close();
      await context.lock.close();
    }
  };
  return {
    stopPendingSpawns: () => context.runtimeSpawner.stopPendingSpawns(),
    bootstrapReceipt: context.bootstrapReceipt,
    scheduleOccurrenceSettlementOwner: async (dispatchId) =>
      scheduleOccurrenceSettlementOwner(context.projection, dispatchId),
    hasBuiltinExecutor: async (claimFence) => builtinRuns.has(claimFence),
    run: runCommand,
    recordReviewDispatchFailure: (taskId, failure, binding) =>
      runCommand(
        {
          kind: "task-amend",
          taskId,
          patches: [{ field: "reviewDispatchFailure", value: JSON.stringify(failure) }],
        },
        binding,
      ),
    presetRun,
    spawnRuntime,
    spawnCenterReview,
    cancelRuntime,
    steerRuntime,
    handoffRuntime,
    awaitRuntimeOutcome: context.awaitRuntimeOutcome,
    runtimeSignalVersion: context.runtimeSignalVersion,
    awaitRuntimeSignal: context.awaitRuntimeSignal,
    runtimeIngress,
    catalog: context.catalog,
    read,
    readDispatchLifecycle: async (query) => context.projection.readDispatchLifecycle(query),
    readEventWitness: async (revision) => context.projection.readEventWitness(revision),
    readPeerRequest: async (requestId) => {
      const result = context.projection.readPeerRequests({ by: "id", requestId });
      return result.status === "ready" ? (result.requests[0] ?? null) : null;
    },
    taskIdForDocumentPath: async (logicalPath) => context.projection.taskIdForDocumentPath(logicalPath),
    readTaskAuthorizationMetadata: async (taskIds) =>
      taskIds.length === 0
        ? []
        : context.projection
            .readTaskIndex({ taskIds })
            .rows.map(({ taskId, parentTaskId, taskClass }) => ({ taskId, parentTaskId, taskClass })),
    readFleetLeases: async (filter) => readFleetLeases(context.projection, filter),
    readTaskAuthorizationAncestry: async (taskIds) =>
      collectTaskAuthorizationAncestry(context.projection, taskIds).rows,
    readNodeAutoClaimAssignments: async (binding) => {
      const graph = await read(
        "repo.triadic.relationGraph",
        {
          facet: "edges",
          relationType: "assigned-to",
          state: "active",
          limit: storageReadPolicy.defaultValue.pageSizes.standard,
        },
        binding,
      );
      return graph.edges.map((relation) => ({
        relation,
        assignedByPersonId:
          relation.workspaceRevision === null
            ? null
            : (context.projection.readEventWitness(relation.workspaceRevision)?.actor.principal.personId ?? null),
      }));
    },
    readNodeAutoClaimTaskBasis: async (query) => readNodeAutoClaimTaskBasisFromProjection(context.projection, query),
    readHomeSummary: async (query: RepoHomeSummaryQuery, binding?: RepoCellBinding) =>
      readRepoHomeSummaryFromProjection({
        projection: context.projection,
        readAgenda: readHandlers["repo.agenda.read"],
        readSessionGroups: (selector) => context.runtimeReads.sessionGroups(selector),
        query,
        binding,
      }),
    [repoCellSynchronousRead]: readNow,
    workspaceSummary: async () => workspaceSummaryFromProjection(context.projection),
    workspaceScope: async (payload) => workspaceScopeFromProjection(context.projection, payload),
    observeTail: (payload, daemon) => {
      if (context.state !== "attached") throw context.cellCodedError("repo_unavailable", context.latched());
      return readObserveTail({
        repoId: context.input.repoId,
        rootDir: context.rootDir,
        mode: context.mode,
        projection: context.projection,
        userRoot: daemon.userRoot,
        daemonId: daemon.daemonId,
        payload,
      });
    },
    get replica() {
      return context.replica;
    },
    verifyReadiness: async () => {
      if (context.state !== "attached") throw context.cellCodedError("repo_unavailable", context.latched());
      const ready = context.projection.readCut().status === "ready";
      if (!ready) throw context.cellCodedError("repo_unavailable", "RepoCell L2 projection is not ready.");
      return { cellState: "attached", l2State: "ready" };
    },
    attach: async (runtimeSessionId, afterCursor, signal) => {
      await context.tail;
      if (context.state !== "attached") throw context.cellCodedError("repo_unavailable", context.latched());
      return context.runtimeStream.attach(runtimeSessionId, afterCursor, signal);
    },
    runtime: context.runtimeStream,
    status: () => withPgReadSnapshot(context.input.repoId, () => repoCellStatus(context)),
    statusCuts: () => repoCellStatusCuts(context),
    inFlightWork: async () =>
      readRepoInFlightWork({
        projection: context.projection,
        repoId: context.input.repoId,
        queueDepth: context.queueDepth,
      }),
    settlePendingMaterialization: async (settlementContext) => {
      await context.tail;
      if (context.state !== "attached") return;
      await context.store.settlePendingMaterialization?.(settlementContext);
    },
    close,
    hibernate: async () => {
      if (
        context.state !== "attached" ||
        !context.canHibernate?.() ||
        builtinRuns.size > 0 ||
        context.queueDepth !== 0 ||
        context.writeQueue.waiting.length !== 0 ||
        context.store.materializationHealth().state !== "ok"
      )
        return false;
      await close();
      return true;
    },
  };
}

type CanonicalRuntimeDispatch = NonNullable<ReturnType<RepoCellApiContext["projection"]["readRuntimeDispatch"]>>;

function executionRoleForDispatch(dispatch: CanonicalRuntimeDispatch): RuntimeExecutionPrincipal["role"] | null {
  if (dispatch.payload.taskId) {
    return dispatch.payload.role === "reviewer"
      ? "reviewer"
      : dispatch.payload.role === "coordinator"
        ? "coordinator"
        : "implementation";
  }
  if (dispatch.payload.reviewTarget?.kind === "decision" && dispatch.payload.role === "reviewer") {
    return "reviewer";
  }
  if (dispatch.payload.reviewTarget) return null;
  return dispatch.payload.role === "read-only" ? "read-only" : "session";
}

function dispatchSettlementExpiresAt(occurredAt: string, nowIso: string): string {
  const nowMs = Date.parse(nowIso);
  const occurredMs = Date.parse(occurredAt);
  const issuedAtMs = Number.isFinite(occurredMs) ? Math.min(occurredMs, nowMs) : nowMs;
  return new Date(issuedAtMs + runtimeExecutionLifetimeMs).toISOString();
}

function executionPrincipalForDispatch(input: {
  readonly dispatch: CanonicalRuntimeDispatch;
  readonly repoId: string;
  readonly projection: RepoCellApiContext["projection"];
  readonly expiresAt: string;
  readonly claimFence?: string | null;
  readonly writerEpoch?: number | null;
}): RuntimeExecutionPrincipal | null {
  const { dispatch } = input;
  const executionRole = executionRoleForDispatch(dispatch);
  if (executionRole === null) return null;
  return {
    personId: dispatch.actor.principal.personId,
    repoId: input.repoId,
    runtimeSessionId: dispatch.payload.runtimeSessionId,
    dispatchId: dispatch.payload.dispatchId,
    taskId: dispatch.payload.taskId ?? null,
    executionId: dispatch.payload.executionId ?? null,
    role: executionRole,
    surfaces: taskExecutionSurfaces(
      dispatch.payload.taskId ? input.projection.read(dispatch.payload.taskId).snapshot.task : null,
      executionRole,
    ),
    source: dispatch.source,
    ...(input.claimFence !== undefined && input.claimFence !== null ? { claimFence: input.claimFence } : {}),
    ...(input.writerEpoch !== undefined && input.writerEpoch !== null ? { writerEpoch: input.writerEpoch } : {}),
    ...(dispatch.payload.reviewTarget?.kind === "decision"
      ? { reviewDecisionId: dispatch.payload.reviewTarget.decisionId }
      : dispatch.payload.reviewTarget?.kind === "task"
        ? { reviewTaskId: dispatch.payload.reviewTarget.taskId }
        : {}),
    expiresAt: input.expiresAt,
  };
}
