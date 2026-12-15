import { consumeKnownError, parseAssignmentExpiry, type SettingsV1 } from "@harness-anything/kernel";
import type { NodeAutoClaimTaskBasis } from "./node-auto-claim-basis.ts";
import type { RepoCell, RepoCellAutoClaimAssignment } from "./repo-cell-types.ts";
import { observeDaemonOperation } from "./daemon-operation.ts";
import { randomUUID } from "node:crypto";
import { readNodeAutoClaimPolicy, type NodeAutoClaimPolicy } from "./node-auto-claim-config.ts";

export type NodeAutoClaimReason =
  | "disabled"
  | "source_not_allowed"
  | "expired"
  | "agent_not_allowed"
  | "concurrency_limit"
  | "assignment_missing"
  | "accepted";

export interface NodeAutoClaimAssignment {
  readonly taskId: string;
  readonly workspaceRevision: number | null;
  readonly expiresAt: string;
  readonly assignedByPersonId: string | null;
  readonly assignedByTeamIds: readonly string[];
}

export interface NodeAutoClaimCandidate {
  readonly taskId: string;
  readonly autoAssignment: NodeAutoClaimAssignment | null;
}

/** Private read-pool metadata. The Fleet reply exposes only candidates and activeTaskIds. */
export type AutoClaimAssignments = readonly RepoCellAutoClaimAssignment[] & {
  poll?: {
    readonly revision: number | null;
    readonly settings?: SettingsV1;
    readonly leaseExpiresAtMs?: number;
    readonly heldAttempts: readonly {
      readonly attempt: { readonly task: { readonly taskId: string } };
      readonly policy: {
        readonly capacity: import("@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts").DispatchReservationState;
      };
    }[];
  };
};

// Keep permission decisions, provider handles and credentials out of the cache. A warm poll
// still resolves the claimant's task-start permissions and current team memberships.
export type NodeAutoClaimPoll = {
  readonly cell: RepoCell;
  readonly activeTaskIds: readonly string[];
} & (
  | { readonly basis: null }
  | {
      readonly basis: NodeAutoClaimTaskBasis;
      readonly settings: SettingsV1;
      readonly assignments: AutoClaimAssignments;
    }
);

export function claimPollExpiry(
  assignments: AutoClaimAssignments,
  nowMs: number,
  basis?: NodeAutoClaimTaskBasis & { readonly leaseExpiresAtMs?: number },
): number {
  let until = Math.min(assignments.poll?.leaseExpiresAtMs ?? Infinity, basis?.leaseExpiresAtMs ?? Infinity);
  // Even a non-matching assignment may open up under "startable" when it expires.
  for (const { relation } of assignments) {
    const expiry = Date.parse(parseAssignmentExpiry(relation.rationale) ?? "");
    if (expiry > nowMs) until = Math.min(until, expiry);
  }
  for (const row of basis?.candidates.rows ?? []) {
    const expiry = Date.parse(row.snapshot.lease?.expiresAt ?? "");
    if (expiry > nowMs) until = Math.min(until, expiry);
  }
  return until;
}

export interface NodeAutoClaimSnapshot {
  readonly candidates: readonly NodeAutoClaimCandidate[];
  readonly activeTaskIds: readonly string[];
}

export function parseNodeAutoClaimSnapshot(value: unknown): NodeAutoClaimSnapshot {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (value as { readonly schema?: unknown }).schema !== "node-auto-claim-candidates/v2" ||
    !Array.isArray((value as { readonly candidates?: unknown }).candidates) ||
    !Array.isArray((value as { readonly activeTaskIds?: unknown }).activeTaskIds) ||
    !(value as { readonly activeTaskIds: unknown[] }).activeTaskIds.every(
      (taskId) => typeof taskId === "string" && taskId.length > 0,
    )
  )
    throw new Error("Fleet auto-claim snapshot is invalid.");
  const candidates = (value as { readonly candidates: unknown[] }).candidates.map((candidate) => {
    if (
      candidate === null ||
      typeof candidate !== "object" ||
      Array.isArray(candidate) ||
      typeof (candidate as { readonly taskId?: unknown }).taskId !== "string" ||
      (candidate as { readonly taskId: string }).taskId.length === 0 ||
      !("autoAssignment" in candidate)
    )
      throw new Error("Fleet auto-claim candidate row is invalid.");
    const candidateRecord = candidate as unknown as { readonly taskId: string; readonly autoAssignment: unknown },
      assignment = candidateRecord.autoAssignment;
    if (assignment === null) return { taskId: candidateRecord.taskId, autoAssignment: null };
    if (typeof assignment !== "object" || Array.isArray(assignment))
      throw new Error("Fleet auto-claim assignment witness is invalid.");
    const assignmentRecord = assignment as { readonly taskId?: unknown; readonly workspaceRevision?: unknown };
    if (
      typeof assignmentRecord.taskId !== "string" ||
      assignmentRecord.taskId !== candidateRecord.taskId ||
      !(
        (typeof assignmentRecord.workspaceRevision === "number" &&
          Number.isSafeInteger(assignmentRecord.workspaceRevision) &&
          assignmentRecord.workspaceRevision >= 0) ||
        assignmentRecord.workspaceRevision === null
      ) ||
      typeof (assignment as { readonly expiresAt?: unknown }).expiresAt !== "string" ||
      (typeof (assignment as { readonly assignedByPersonId?: unknown }).assignedByPersonId !== "string" &&
        (assignment as { readonly assignedByPersonId?: unknown }).assignedByPersonId !== null) ||
      !Array.isArray((assignment as { readonly assignedByTeamIds?: unknown }).assignedByTeamIds) ||
      !(assignment as { readonly assignedByTeamIds: unknown[] }).assignedByTeamIds.every(
        (teamId) => typeof teamId === "string",
      )
    )
      throw new Error("Fleet auto-claim assignment witness is invalid.");
    return {
      taskId: candidateRecord.taskId,
      autoAssignment: assignment as NodeAutoClaimAssignment,
    };
  });
  const activeTaskIds = (value as { readonly activeTaskIds: string[] }).activeTaskIds;
  if (new Set(activeTaskIds).size !== activeTaskIds.length)
    throw new Error("Fleet auto-claim active task list contains duplicates.");
  return { candidates, activeTaskIds };
}

export function parseNodeAutoClaimCandidates(value: unknown): readonly NodeAutoClaimCandidate[] {
  return parseNodeAutoClaimSnapshot(value).candidates;
}

export interface NodeAutoClaimDecision {
  readonly accepted: boolean;
  readonly reason: NodeAutoClaimReason;
}

export function nodeAutoClaimLeaseKey(input: {
  readonly repoId: string;
  readonly taskId: string;
  readonly nodeId: string;
  readonly lease: { readonly phase?: unknown; readonly source?: unknown } | null | undefined;
}): string | null {
  if (input.lease?.phase !== "held") return null;
  const source = input.lease.source;
  if (!source || typeof source !== "object") return null;
  const kind = (source as { readonly kind?: unknown }).kind,
    nodeId = (source as { readonly nodeId?: unknown }).nodeId;
  return kind === "node" && nodeId === input.nodeId ? `${input.repoId}:${input.taskId}` : null;
}

export function decideNodeAutoClaim(input: {
  readonly policy: NodeAutoClaimPolicy;
  readonly assignment: NodeAutoClaimAssignment | null;
  readonly ownerPersonId: string;
  readonly now: string;
  readonly agentId: string;
  readonly activeCount: number;
}): NodeAutoClaimDecision {
  const { policy, assignment } = input;
  if (!policy.enabled) return { accepted: false, reason: "disabled" };
  if (assignment === null) return { accepted: false, reason: "assignment_missing" };
  const expiry = Date.parse(assignment.expiresAt),
    now = Date.parse(input.now);
  if (!Number.isFinite(expiry) || !Number.isFinite(now) || expiry <= now) return { accepted: false, reason: "expired" };
  if (input.activeCount >= policy.maxConcurrent) return { accepted: false, reason: "concurrency_limit" };
  if (!policy.allowedAgentIds.includes(input.agentId)) return { accepted: false, reason: "agent_not_allowed" };
  const sameOwner = assignment.assignedByPersonId === input.ownerPersonId,
    sourceAllowed =
      sameOwner ||
      (assignment.assignedByPersonId !== null &&
        policy.allowedSources.personIds.includes(assignment.assignedByPersonId)) ||
      assignment.assignedByTeamIds.some((teamId) => policy.allowedSources.teamIds.includes(teamId));
  return sourceAllowed ? { accepted: true, reason: "accepted" } : { accepted: false, reason: "source_not_allowed" };
}

export interface NodeAutoClaimLoop {
  readonly trigger: (
    reason: string,
    releasedTask?: { readonly repoId: string; readonly taskId: string },
  ) => Promise<void>;
  readonly close: () => Promise<void>;
  readonly diagnostics: () => readonly NodeAutoClaimDiagnosticRow[];
  readonly inFlightCount: () => number;
}

export interface NodeAutoClaimDiagnosticRow {
  readonly repoId: string;
  readonly taskId: string | null;
  readonly reason:
    | NodeAutoClaimReason
    | "config_invalid"
    | "authentication_required"
    | "claim_failed"
    | "auto_upgrade_draining";
  readonly detail: string;
  readonly observedAt: string;
  readonly assignedByPersonId?: string;
  readonly agentId?: string;
}

export interface NodeAutoClaimLoopInput<TRepo, TCandidate> {
  readonly userRoot: string;
  readonly now: () => string;
  /** Daemon-close lifetime: a scan it aborts is shutdown work, not a close failure. */
  readonly signal?: AbortSignal;
  readonly ownerPersonIdFor: (repo: TRepo) => Promise<string | null>;
  readonly repos: () => readonly TRepo[];
  readonly repoIdOf: (repo: TRepo) => string;
  readonly candidates: (repo: TRepo) => Promise<readonly TCandidate[]>;
  readonly taskIdOf: (candidate: TCandidate) => string;
  readonly assignmentOf: (candidate: TCandidate) => Promise<NodeAutoClaimAssignment | null>;
  readonly activeTaskKeys: () => Promise<readonly string[]>;
  readonly agentIds: (repo: TRepo, policy: NodeAutoClaimPolicy) => readonly string[];
  readonly claimAndRun: (
    repo: TRepo,
    candidate: TCandidate,
    agentId: string,
    dispatchKey: string,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly onDiagnostic?: (row: NodeAutoClaimDiagnosticRow) => void;
  readonly pauseReason?: () => string | null;
}

export function openNodeAutoClaimLoop<TRepo, TCandidate>(
  input: NodeAutoClaimLoopInput<TRepo, TCandidate>,
): NodeAutoClaimLoop {
  const rows: NodeAutoClaimDiagnosticRow[] = [],
    controllers = new Set<AbortController>(),
    runs = new Set<Promise<void>>(),
    inFlight = new Set<string>(),
    released = new Set<string>(),
    settled = new Map<string, number | null>();
  let failed = new Map<string, number | null>();
  let closed = false,
    pending: Promise<void> | null = null,
    queuedReason: string | null = null,
    lastPolicyFingerprint: string | null = null;
  const record = (row: NodeAutoClaimDiagnosticRow): void => {
    rows.push(row);
    if (rows.length > 200) rows.splice(0, rows.length - 200);
    input.onDiagnostic?.(row);
  };
  const scan = async (_reason: string): Promise<void> => {
    const paused = input.pauseReason?.();
    if (paused) {
      for (const repo of input.repos()) {
        if (closed) return;
        record({
          repoId: input.repoIdOf(repo),
          taskId: null,
          reason: "auto_upgrade_draining",
          detail: paused,
          observedAt: input.now(),
        });
      }
      return;
    }
    const configured = readNodeAutoClaimPolicy(input.userRoot),
      policyFingerprint = configured.diagnostic === "valid" ? JSON.stringify(configured.policy) : configured.diagnostic;
    if (lastPolicyFingerprint !== null && policyFingerprint !== lastPolicyFingerprint) failed.clear();
    lastPolicyFingerprint = policyFingerprint;
    let slots: number;
    try {
      slots = new Set([...(await input.activeTaskKeys()), ...[...inFlight].filter((key) => !released.has(key))]).size;
    } catch (error) {
      record({
        repoId: "*",
        taskId: null,
        reason: "claim_failed",
        detail: error instanceof Error ? error.message : String(error),
        observedAt: input.now(),
      });
      throw error;
    }
    for (const repo of input.repos()) {
      if (closed) return;
      const repoId = input.repoIdOf(repo);
      if (configured.diagnostic === "invalid_json" || configured.diagnostic === "invalid_policy") {
        record({
          repoId,
          taskId: null,
          reason: "config_invalid",
          detail: configured.error ?? configured.diagnostic,
          observedAt: input.now(),
        });
        continue;
      }
      const policy = configured.policy;
      let ownerPersonId: string | null;
      try {
        ownerPersonId = policy.enabled ? await input.ownerPersonIdFor(repo) : null;
      } catch (error) {
        record({
          repoId,
          taskId: null,
          reason:
            error instanceof Error && error.message.includes("authentication_required")
              ? "authentication_required"
              : "claim_failed",
          detail: error instanceof Error ? error.message : String(error),
          observedAt: input.now(),
        });
        throw error;
      }
      if (!policy.enabled || ownerPersonId === null) {
        record({
          repoId,
          taskId: null,
          reason: policy.enabled ? "source_not_allowed" : "disabled",
          detail: policy.enabled ? "node owner is unavailable" : "policy disabled",
          observedAt: input.now(),
        });
        continue;
      }
      let candidates: readonly TCandidate[];
      try {
        candidates = await input.candidates(repo);
      } catch (error) {
        record({
          repoId,
          taskId: null,
          reason:
            error instanceof Error && error.message.includes("authentication_required")
              ? "authentication_required"
              : "claim_failed",
          detail: error instanceof Error ? error.message : String(error),
          observedAt: input.now(),
        });
        throw error;
      }
      const candidateKeys = new Set(candidates.map((candidate) => `${repoId}:${input.taskIdOf(candidate)}`));
      for (const key of settled.keys())
        if (key.startsWith(`${repoId}:`) && !candidateKeys.has(key)) settled.delete(key);
      for (const key of failed.keys()) if (key.startsWith(`${repoId}:`) && !candidateKeys.has(key)) failed.delete(key);
      const agents = input.agentIds(repo, policy);
      for (const candidate of candidates) {
        const taskId = input.taskIdOf(candidate),
          activeTaskKey = `${repoId}:${taskId}`,
          agentId = agents[0];
        if (inFlight.has(activeTaskKey)) {
          record({
            repoId,
            taskId,
            reason: "concurrency_limit",
            detail: "task is already being auto-claimed",
            observedAt: input.now(),
          });
          continue;
        }
        let assignment: NodeAutoClaimAssignment | null;
        try {
          assignment = await input.assignmentOf(candidate);
        } catch (error) {
          record({
            repoId,
            taskId,
            reason: "claim_failed",
            detail: error instanceof Error ? error.message : String(error),
            observedAt: input.now(),
          });
          throw error;
        }
        if (assignment && settled.get(activeTaskKey) === assignment.workspaceRevision) continue;
        if (failed.has(activeTaskKey) && failed.get(activeTaskKey) === (assignment?.workspaceRevision ?? null))
          continue;
        if (!agentId) {
          record({
            repoId,
            taskId,
            reason: "agent_not_allowed",
            detail: "no allowed local Agent",
            observedAt: input.now(),
          });
          continue;
        }
        const decision = decideNodeAutoClaim({
          policy,
          assignment,
          ownerPersonId,
          now: input.now(),
          agentId,
          activeCount: slots,
        });
        if (!decision.accepted) {
          record({
            repoId,
            taskId,
            reason: decision.reason,
            detail: decision.reason,
            observedAt: input.now(),
            ...(assignment?.assignedByPersonId ? { assignedByPersonId: assignment.assignedByPersonId } : {}),
          });
          continue;
        }
        record({
          repoId,
          taskId,
          reason: "accepted",
          detail: `starting with Agent ${agentId}`,
          observedAt: input.now(),
          ...(assignment?.assignedByPersonId ? { assignedByPersonId: assignment.assignedByPersonId } : {}),
          agentId,
        });
        slots += 1;
        inFlight.add(activeTaskKey);
        released.delete(activeTaskKey);
        const settlementRevision = assignment!.workspaceRevision;
        const controller = new AbortController();
        controllers.add(controller);
        let completed = false;
        const run = observeDaemonOperation(
          { method: "node.auto-claim.run", repoId, actor: "daemon", phase: "claim-and-runtime" },
          () =>
            input.claimAndRun(
              repo,
              candidate,
              agentId,
              `node-auto-claim:${repoId}:${taskId}:${randomUUID()}`,
              controller.signal,
            ),
        )
          .then(
            () => {
              completed = true;
            },
            (error: unknown) => {
              if (controller.signal.aborted) return;
              record({
                repoId,
                taskId,
                reason: "claim_failed",
                detail: error instanceof Error ? error.message : String(error),
                observedAt: input.now(),
              });
            },
          )
          .finally(() => {
            controllers.delete(controller);
            inFlight.delete(activeTaskKey);
            released.delete(activeTaskKey);
            runs.delete(run);
            if (completed) {
              settled.set(activeTaskKey, settlementRevision);
              if (failed.has(activeTaskKey)) {
                failed = new Map([...failed].filter(([entryKey]) => entryKey !== activeTaskKey));
              }
            } else if (!controller.signal.aborted) {
              failed.set(activeTaskKey, settlementRevision);
            }
            void trigger("runtime-settled").catch((error: unknown) => {
              record({
                repoId,
                taskId,
                reason: "claim_failed",
                detail: error instanceof Error ? error.message : String(error),
                observedAt: input.now(),
              });
            });
          });
        runs.add(run);
      }
    }
  };
  const trigger = (
    reason: string,
    releasedTask?: { readonly repoId: string; readonly taskId: string },
  ): Promise<void> => {
    if (releasedTask) {
      const releasedKey = `${releasedTask.repoId}:${releasedTask.taskId}`;
      if (inFlight.has(releasedKey)) released.add(releasedKey);
    }
    if (closed) return Promise.resolve();
    if (reason === "rpc-wake") failed.clear();
    if (pending) {
      queuedReason = reason;
      return pending;
    }
    pending = (async () => {
      let nextReason: string | null = reason;
      while (!closed && nextReason !== null) {
        queuedReason = null;
        const reason = nextReason;
        await observeDaemonOperation({ method: "node.auto-claim.scan", actor: "daemon", phase: reason }, () =>
          scan(reason),
        );
        nextReason = queuedReason;
      }
    })().finally(() => {
      pending = null;
    });
    return pending;
  };
  const close = async (): Promise<void> => {
    closed = true;
    for (const controller of controllers) controller.abort();
    try {
      await pending;
    } catch (error) {
      // Only the cancellation this close issued is shutdown work. A scan that failed for another
      // reason still rejects close, even while the lifetime is aborted.
      if (input.signal?.aborted && error === input.signal.reason) consumeKnownError(error);
      else throw error;
    }
    await Promise.allSettled([...runs]);
  };
  return { trigger, close, diagnostics: () => rows, inFlightCount: () => inFlight.size };
}
