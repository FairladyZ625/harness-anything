import { isJsonObject } from "./json-rpc-types.ts";
import { validationError } from "./daemon-protocol-validate-entities.ts";
import {
  residentCeoCallerKindWords,
  residentCeoDelegationStatusWords,
  residentCeoWakeCauseWords,
} from "./daemon-protocol-vocabulary.ts";
import {
  isValidResidentCeoSessionRotationMetadata,
  validResidentCeoFallbacks,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function validDelegation(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    typeof value.delegationId === "string" &&
    Number.isSafeInteger(value.version) &&
    Number.isSafeInteger(value.rootDelegationVersion) &&
    residentCeoDelegationStatusWords.some((status) => status === value.status) &&
    isJsonObject(value.caller) &&
    typeof value.caller.id === "string" &&
    (residentCeoCallerKindWords as readonly string[]).includes(String(value.caller.kind)) &&
    isJsonObject(value.wake) &&
    value.wake.delegationId === value.delegationId &&
    (value.delivery === null ||
      (isJsonObject(value.delivery) &&
        value.delivery.delegationId === value.delegationId &&
        value.delivery.rootDelegationVersion === value.rootDelegationVersion))
  );
}

function isValidResidentCeoProfileValue(value: unknown): boolean {
  if (!isJsonObject(value)) return false;
  if (
    value.schema !== "resident-ceo-profile/v1" ||
    typeof value.principalPersonId !== "string" ||
    typeof value.runtimeInstanceId !== "string" ||
    (value.fallbackRuntimeInstances !== undefined && !validResidentCeoFallbacks(value.fallbackRuntimeInstances)) ||
    typeof value.model !== "string" ||
    !Number.isSafeInteger(value.heartbeatIntervalSec) ||
    !isNullableString(value.persistentSessionId) ||
    (value.status !== "running" && value.status !== "stopped") ||
    (value.lastWake !== null && !isJsonObject(value.lastWake)) ||
    typeof value.updatedAt !== "string"
  )
    return false;
  // N/N-1 forward & backward compatibility: Phase 2/3 fields are optional when absent (older daemon)
  // and validated loosely by type when present; additive fields from newer daemons are preserved.
  if (value.repoId !== undefined && typeof value.repoId !== "string") return false;
  if (value.executionPolicy !== undefined && typeof value.executionPolicy !== "string") return false;
  if (!isValidResidentCeoSessionRotationMetadata(value)) return false;
  if (value.defaultWorkId !== undefined && !isNullableString(value.defaultWorkId)) return false;
  if (value.defaultAgentId !== undefined && !isNullableString(value.defaultAgentId)) return false;
  if (
    value.autoApproveSenders !== undefined &&
    (!Array.isArray(value.autoApproveSenders) || !value.autoApproveSenders.every((entry) => typeof entry === "string"))
  )
    return false;
  if (
    value.trustedSenders !== undefined &&
    (!Array.isArray(value.trustedSenders) ||
      !value.trustedSenders.every(
        (entry) => isJsonObject(entry) && typeof entry.personId === "string" && typeof entry.trust === "string",
      ))
  )
    return false;
  if (value.approvalGate !== undefined && !isJsonObject(value.approvalGate)) return false;
  if (value.proposals !== undefined && (!Array.isArray(value.proposals) || !value.proposals.every(isJsonObject)))
    return false;
  if (
    value.delegations !== undefined &&
    (!Array.isArray(value.delegations) || !value.delegations.every(validDelegation))
  )
    return false;
  if (value.history !== undefined && (!Array.isArray(value.history) || !value.history.every(isValidHistoryEntry)))
    return false;
  return true;
}

function isValidHistoryEntry(value: unknown): boolean {
  if (!isJsonObject(value)) return false;
  return (
    typeof value.wakeId === "string" &&
    (residentCeoWakeCauseWords as readonly string[]).includes(String(value.cause)) &&
    typeof value.requestedAt === "string" &&
    isNullableString(value.completedAt) &&
    (value.status === "running" || value.status === "succeeded" || value.status === "failed") &&
    isNullableString(value.runtimeSessionId) &&
    (value.requestText === undefined || isNullableString(value.requestText)) &&
    (value.responseText === undefined || isNullableString(value.responseText)) &&
    (value.detail === undefined || isNullableString(value.detail))
  );
}

function isValidWatcherStatus(value: unknown): boolean {
  if (!isJsonObject(value)) return false;
  return (
    (value.state === "starting" ||
      value.state === "active" ||
      value.state === "retrying" ||
      value.state === "inactive" ||
      value.state === "repo_mismatch") &&
    typeof value.active === "boolean" &&
    typeof value.repoId === "string" &&
    isNullableString(value.profileRepoId) &&
    isNullableString(value.startedAt) &&
    isNullableString(value.lastCheckedAt) &&
    typeof value.consecutiveFailures === "number" &&
    Number.isSafeInteger(value.consecutiveFailures) &&
    value.consecutiveFailures >= 0 &&
    isNullableString(value.lastErrorCode) &&
    isNullableString(value.lastErrorMessage) &&
    isNullableString(value.lastErrorAt)
  );
}

/**
 * Validates `repo.residentCeo.*` RPC responses without forcing them through `command-receipt/v2`.
 * Preserves N/N-1 compatibility by accepting absent optional Phase 2/3 fields from older daemons
 * and tolerating additive fields from newer daemons.
 */
export function validateResidentCeoRpcResult(method: string, value: unknown): readonly string[] {
  if (!isJsonObject(value)) return [validationError(method, "$", value, "must be an object")];
  if (value.ok !== true) return [validationError(method, "ok", value.ok, "must be true")];
  if (value.profile !== null && !isValidResidentCeoProfileValue(value.profile))
    return [validationError(method, "profile", value.profile, "must be null or a valid resident-ceo-profile/v1")];
  if (value.summary !== undefined && typeof value.summary !== "string")
    return [validationError(method, "summary", value.summary, "must be a string")];
  if (value.watcher !== undefined && !isValidWatcherStatus(value.watcher))
    return [validationError(method, "watcher", value.watcher, "must be a valid resident CEO watcher status")];
  if (method === "repo.residentCeo.status") {
    if (value.effectivePermissions !== undefined && !isJsonObject(value.effectivePermissions))
      return [
        validationError(
          method,
          "effectivePermissions",
          value.effectivePermissions,
          "must be an effective permissions summary object",
        ),
      ];
    if (
      value.pendingProposals !== undefined &&
      (!Array.isArray(value.pendingProposals) || !value.pendingProposals.every(isJsonObject))
    )
      return [
        validationError(
          method,
          "pendingProposals",
          value.pendingProposals,
          "must be an array of pending proposal diagnostics",
        ),
      ];
  }
  if (
    method === "repo.residentCeo.delegations.list" &&
    (!Array.isArray(value.delegations) || !value.delegations.every(validDelegation))
  )
    return [validationError(method, "delegations", value.delegations, "expected delegation records")];
  if (method === "repo.residentCeo.delegation.read") {
    const record = value.delegation;
    if (
      !isJsonObject(record) ||
      !validDelegation(record) ||
      !Array.isArray(value.proposals) ||
      !value.proposals.every(
        (p) =>
          isJsonObject(p) &&
          p.delegationId === record.delegationId &&
          p.rootDelegationVersion === record.rootDelegationVersion,
      ) ||
      !(
        value.delivery === null ||
        (isJsonObject(value.delivery) &&
          value.delivery.delegationId === record.delegationId &&
          value.delivery.rootDelegationVersion === record.rootDelegationVersion)
      )
    )
      return [validationError(method, "delegation", record, "expected bound proposals and delivery")];
  }
  const submission =
    method === "repo.residentCeo.delegate" || (method === "repo.residentCeo.chat" && value.delegationId !== undefined);
  const cancellation =
    method === "repo.residentCeo.delegation.cancel" ||
    (method === "repo.residentCeo.stop" && value.delegationId !== undefined);
  if (
    (submission || cancellation) &&
    (!isJsonObject(value.delegation) ||
      !validDelegation(value.delegation) ||
      value.delegationId !== value.delegation.delegationId)
  )
    return [validationError(method, "delegation", value.delegation, "expected matching delegation")];
  if (submission && (typeof value.deduplicated !== "boolean" || !isNullableString(value.response)))
    return [validationError(method, "response", value.response, "expected submission receipt")];
  if (
    cancellation &&
    (value.status !== "cancelled" ||
      typeof value.quiescent !== "boolean" ||
      typeof value.ceoStillRunning !== "boolean" ||
      ![
        value.cancelledWakeRuntimeSessionIds,
        value.cancelledProposalIds,
        value.cancelledChildRuntimeSessionIds,
        value.remainingActiveRuntimeSessionIds,
      ].every((ids) => Array.isArray(ids) && ids.every((id) => typeof id === "string")) ||
      (value.quiescent &&
        Array.isArray(value.remainingActiveRuntimeSessionIds) &&
        value.remainingActiveRuntimeSessionIds.length))
  )
    return [validationError(method, "quiescent", value.quiescent, "expected cancellation proof")];
  if (method === "repo.residentCeo.chat" && value.response !== undefined && !isNullableString(value.response))
    return [validationError(method, "response", value.response, "must be a string or null")];
  if (method === "repo.residentCeo.proposals") {
    if (!Array.isArray(value.proposals) || !value.proposals.every(isJsonObject))
      return [validationError(method, "proposals", value.proposals, "must be an array of delegation proposals")];
    if (
      value.pendingProposalBlocks !== undefined &&
      (!Array.isArray(value.pendingProposalBlocks) || !value.pendingProposalBlocks.every(isJsonObject))
    )
      return [
        validationError(
          method,
          "pendingProposalBlocks",
          value.pendingProposalBlocks,
          "must be an array of pending proposal block explanations",
        ),
      ];
  }
  if (method === "repo.residentCeo.history") {
    if (!Array.isArray(value.history) || !value.history.every(isValidHistoryEntry))
      return [validationError(method, "history", value.history, "must be an array of resident CEO history entries")];
    if (value.nextCursor !== undefined && !isNullableString(value.nextCursor))
      return [validationError(method, "nextCursor", value.nextCursor, "must be a string or null")];
    if (value.hasMore !== undefined && typeof value.hasMore !== "boolean")
      return [validationError(method, "hasMore", value.hasMore, "must be a boolean")];
  }
  if (
    (method === "repo.residentCeo.approve" || method === "repo.residentCeo.reject") &&
    value.proposal !== undefined &&
    !isJsonObject(value.proposal)
  )
    return [validationError(method, "proposal", value.proposal, "must be a delegation proposal object")];
  return [];
}
