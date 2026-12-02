import { runtimeSteerSupported } from "@harness-anything/kernel/internal/domain/runtime-instance-scheduling.ts";
import { AgentScopeConflictError, readProjectedAgentDeclaration } from "./agent-declaration-resolution.ts";
import { makeSquadCanonicalReader } from "@harness-anything/application/internal/queries/squad-canonical-read.ts";
import { readCanonicalRuntimeResult } from "./runtime-result-read.ts";
import { createEntityStore } from "@harness-anything/storage";
import { readLocalAgentRecord, readLocalAgentRecords } from "./local-agent-store.ts";
import {
  localDeclarationMatchesSharedValue,
  parseSquadDeclarationV1,
  resolveAgentHostAccess,
  resolveAgentScope,
  type AgentScope,
  type SquadDeclarationV1,
  type WriteReceiptDraft as WriteReceipt,
} from "@harness-anything/kernel";
import {
  agentDeclarationInvalidError,
  declarationRevision,
  storedAgentDeclarationOutcome,
  validateAgentEntityAction,
} from "./agent-entities.ts";
import type { RepoCellRuntimeContext } from "./repo-cell-types.ts";
import { cellCriterionError } from "./repo-cell-errors.ts";
import type { EntityActionCatalogRunner } from "@harness-anything/application/internal/commands/entity-action-catalog-executor.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";

export function makeSquadActionRuntime(cell: RepoCellRuntimeContext): EntityActionCatalogRunner {
  return (contract, action, binding, opId): WriteReceipt => {
    const revision = cell.projection.readCut().watermark;
    if (contract.id === "list") return cell.readResult(opId, listSquads(cell), revision, null) as WriteReceipt;
    if (contract.id === "inspect")
      return cell.readResult(opId, inspectSquad(cell, squadRequiredText(action.squadId, "squadId")), revision, null);
    if (contract.id === "validate") {
      const report = validateAgentEntityAction({
        rootDir: cell.rootDir,
        action,
        entityStore: createEntityStore(cell.store),
        runtimeInstances: cell.input.runtimeInstances?.(),
        fleetRuntimeInstances: cell.input.fleetRuntimeInstances?.(),
      });
      return cell.readResult(opId, report as object, revision, null);
    }
    if (contract.id === "status") {
      const raw = makeSquadCanonicalReader({
        projection: cell.projection,
        readResult: (ref) => readCanonicalRuntimeResult(cell.store, ref),
      }).status(squadRequiredText(action.squadRunId, "squadRunId")) as unknown as JsonObject;
      return coordinatorReceipt(cell, raw, opId, revision, []);
    }
    throw cell.cellCodedError("invalid_store", `Squad Action ${contract.id} has no catalog runtime implementation.`);
  };
}

export function makeAgentActionRuntime(cell: RepoCellRuntimeContext, userRoot?: string): EntityActionCatalogRunner {
  return (contract, action, _binding, opId): WriteReceipt => {
    const revision = cell.projection.readCut().sourceRevision;
    if (contract.id === "list")
      return cell.readResult(opId, listAgents(cell, action.scope, userRoot), revision, null) as WriteReceipt;
    if (contract.id === "inspect")
      return cell.readResult(
        opId,
        inspectAgent(cell, squadRequiredText(action.agentId, "agentId"), userRoot),
        revision,
        null,
      );
    if (contract.id === "validate") {
      const report = validateAgentEntityAction({
        rootDir: cell.rootDir,
        action,
        runtimeInstances: cell.input.runtimeInstances?.(),
        fleetRuntimeInstances: cell.input.fleetRuntimeInstances?.(),
      });
      return cell.readResult(opId, report, revision, null);
    }
    throw cell.cellCodedError("invalid_store", `Agent Action ${contract.id} has no catalog runtime implementation.`);
  };
}

function listAgents(cell: RepoCellRuntimeContext, scope: unknown = "all", userRoot?: string): object {
  const agents = cell.projection.listEntities("agent").map(({ value, id, freshness }) => {
    if (freshness === "orphaned")
      return {
        id,
        layer: "user" as const,
        state: "missing" as const,
        error: { code: "agent_not_found" as const, hint: `${id} is not an installed agent.` },
      };
    const outcome = storedAgentDeclarationOutcome({
      agentId: id,
      read: () => readProjectedAgentDeclaration(value),
    });
    if (outcome.kind !== "ok")
      return {
        id,
        layer: "user" as const,
        state: "invalid" as const,
        error: {
          code: "invalid_entity_contract" as const,
          hint: outcome.kind === "invalid" ? outcome.error.message : `${id} is not an installed agent.`,
        },
      };
    const { instructions: _instructions, ...row } = outcome.value;
    const hostAccess = resolveAgentHostAccess(outcome.value.hostAccess);
    return {
      ...row,
      hostAccess: hostAccess.hostAccess,
      hostAccessSource: hostAccess.hostAccessSource,
      layer: "user" as const,
      source: `agents/${id}.json`,
    };
  });
  const localRoot = userRoot ?? cell.input?.userRoot,
    localRepoId = cell.input?.repoId;
  if (localRoot !== undefined && localRepoId !== undefined) {
    const sharedIds = new Set(agents.map((agent) => (agent as { readonly id: string }).id));
    for (const record of readLocalAgentRecords(localRoot, localRepoId)) {
      const declaration = record.declaration;
      if (sharedIds.has(declaration.id)) {
        const shared = cell.projection.getEntity("agent", declaration.id);
        if (shared && localDeclarationMatchesSharedValue(declaration, shared.value, record.pendingTransfer)) continue;
        throw new AgentScopeConflictError(declaration.id);
      }
      const { instructions: _instructions, ...row } = declaration;
      agents.push({
        ...row,
        hostAccess: resolveAgentHostAccess(declaration.hostAccess).hostAccess,
        hostAccessSource: resolveAgentHostAccess(declaration.hostAccess).hostAccessSource,
        layer: "user",
        source: `local-agents/${localRepoId}/${declaration.id}.json`,
      });
    }
  }
  return {
    schema: "agent-list/v1",
    agents:
      scope === "all" || scope === undefined
        ? agents
        : agents.filter((agent) => resolveAgentScope((agent as { readonly scope?: AgentScope }).scope) === scope),
  };
}

function inspectAgent(cell: RepoCellRuntimeContext, agentId: string, userRoot?: string): object {
  const row = cell.projection.getEntity("agent", agentId);
  const localRoot = userRoot ?? cell.input?.userRoot,
    localRepoId = cell.input?.repoId;
  const local =
    localRoot === undefined || localRepoId === undefined ? null : readLocalAgentRecord(localRoot, localRepoId, agentId);
  if (local && row && !localDeclarationMatchesSharedValue(local.declaration, row.value, local.pendingTransfer))
    throw new AgentScopeConflictError(agentId);
  if (local && row === null) {
    const hostAccess = resolveAgentHostAccess(local.declaration.hostAccess);
    return {
      schema: "agent-inspection/v1",
      runtimeCapabilities: local.declaration.runtimes.map(({ type: kindId }) => ({
        kindId,
        steerSupported: runtimeSteerSupported(kindId),
      })),
      workspaceRevision: local.revision,
      hostAccess: hostAccess.hostAccess,
      hostAccessSource: hostAccess.hostAccessSource,
      agent: local.declaration,
    };
  }
  if (!row)
    throw cellCriterionError(
      "agent_not_found",
      `${agentId} is not an installed agent.`,
      "inspect",
      "agent/entity-present",
      ["Run ha agent list and choose an existing Agent id."],
    );
  try {
    const agent = readProjectedAgentDeclaration(row.value);
    const hostAccess = resolveAgentHostAccess(agent.hostAccess);
    return {
      schema: "agent-inspection/v1",
      runtimeCapabilities: agent.runtimes.map(({ type: kindId }) => ({
        kindId,
        steerSupported: runtimeSteerSupported(kindId),
      })),
      // The delete/install guards compare against the declaration's own revision
      // (currentVersion: the last upsert event; agent_retired does not move it), so the
      // inspect read must state that number, not the row's lifecycle-advanced revision.
      workspaceRevision: declarationRevision(row),
      hostAccess: hostAccess.hostAccess,
      hostAccessSource: hostAccess.hostAccessSource,
      agent,
    };
  } catch (error) {
    // An installed declaration whose stored shape the current schema rejects is a reinstall need
    // for that agent; the inspect read answers with the command, not the raw contract message.
    if ((error as { readonly code?: unknown }).code !== "invalid_entity_contract") throw error;
    throw cellCriterionError(
      "agent_declaration_invalid",
      agentDeclarationInvalidError(agentId, error).message,
      "inspect",
      "agent/declaration-schema",
      [`Rewrite harness/agents/${agentId}.json, then run ha agent install --source harness/agents/${agentId}.json.`],
    );
  }
}

type SquadListRow =
  | (Omit<SquadDeclarationV1, "roster"> & {
      readonly layer: "user";
      readonly source: string;
    })
  | {
      readonly id: string;
      readonly layer: "user";
      readonly state: "invalid";
      readonly error: { readonly code: "invalid_entity_contract"; readonly hint: string };
    };

function listSquads(cell: RepoCellRuntimeContext): {
  readonly schema: "squad-list/v1";
  readonly squads: SquadListRow[];
} {
  const squads = cell.projection.listEntities("squad").map(({ value, id }) => {
    try {
      const declaration = parseSquadDeclarationV1(value),
        { roster: _roster, ...row } = declaration;
      return {
        ...row,
        layer: "user" as const,
        source: `squads/${id}.json`,
      };
    } catch (error) {
      if ((error as { readonly code?: unknown })?.code !== "invalid_entity_contract") throw error;
      return {
        id,
        layer: "user" as const,
        state: "invalid" as const,
        error: {
          code: "invalid_entity_contract" as const,
          hint: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });
  return { schema: "squad-list/v1", squads };
}

function inspectSquad(cell: RepoCellRuntimeContext, squadId: string): object {
  const row = cell.projection.getEntity("squad", squadId);
  if (!row)
    throw cellCriterionError(
      "squad_not_found",
      `${squadId} is not an installed squad.`,
      "inspect",
      "squad/entity-present",
      ["Run ha squad list and choose an existing Squad id."],
    );
  let squad: SquadDeclarationV1;
  try {
    squad = parseSquadDeclarationV1(row.value);
  } catch (error) {
    // An installed declaration whose stored shape the current schema rejects is a reinstall need
    // for that squad; the inspect read answers with the command, not the raw contract message.
    if ((error as { readonly code?: unknown }).code !== "invalid_entity_contract") throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw cellCriterionError(
      "squad_declaration_invalid",
      `Squad ${squadId} is installed, but its stored declaration no longer satisfies ` +
        `squad-declaration/v1 (${reason}). Rewrite harness/squads/${squadId}.json with the current ` +
        `declaration shape, then run ha squad install --source harness/squads/${squadId}.json.`,
      "inspect",
      "squad/declaration-schema",
      [`Rewrite harness/squads/${squadId}.json, then run ha squad install --source harness/squads/${squadId}.json.`],
    );
  }
  const missing = [...new Set([squad.leader, ...squad.workers])]
    .map((agentId) => unavailableMember(cell, agentId))
    .filter((entry): entry is { readonly agentId: string; readonly hint: string } => entry !== null);
  if (missing.length)
    throw cellCriterionError(
      "squad_agent_not_found",
      `Squad ${squad.id} references unavailable agents: ${missing.map(({ agentId }) => agentId).join(", ")}.`,
      "inspect",
      "squad/member-declarations",
      missing.map(({ hint }) => `${hint}, then retry ha squad inspect ${squad.id}.`),
    );
  return {
    schema: "squad-inspection/v1",
    workspaceRevision: declarationRevision(row),
    squad,
  };
}

function coordinatorReceipt(
  cell: RepoCellRuntimeContext,
  raw: JsonObject,
  opId: string,
  revision: number,
  effects: readonly string[],
): WriteReceipt {
  const cut = cell.projection.readCut();
  return {
    ...raw,
    outcome: "applied",
    opId,
    revision,
    evidence: JSON.stringify(raw),
    visibility: "center",
    proof: {
      committedRevision: revision,
      appliedCut: cut.watermark,
      durable: true,
      canonicalVisible: cut.status === "ready",
      worktreeVisible: true,
    },
    effects,
    updatedProjection: null,
  } as unknown as WriteReceipt;
}

/**
 * One squad member is unavailable either because it is absent or because its stored declaration
 * fails the current schema (the declaration-rewrite window); each case names its own recovery.
 */
function unavailableMember(
  cell: RepoCellRuntimeContext,
  agentId: string,
): { readonly agentId: string; readonly hint: string } | null {
  const agent = cell.projection.getEntity("agent", agentId);
  if (agent === null) return { agentId, hint: `Install agent/${agentId}` };
  const outcome = storedAgentDeclarationOutcome({
    agentId,
    read: () => readProjectedAgentDeclaration(agent.value),
  });
  if (outcome.kind === "ok") return null;
  return {
    agentId,
    hint: outcome.kind === "invalid" ? outcome.error.message : `Install agent/${agentId}`,
  };
}

function squadRequiredText(value: unknown, field: string): string {
  if (typeof value === "string" && value.trim()) return value;
  throw Object.assign(new Error(`${field} is required.`), { code: "invalid_command" });
}
