import {
  parseAssignmentExpiry,
  type TaskClaimScope,
  type TaskProjection,
  type TaskProjectionQueries,
} from "@harness-anything/kernel";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { nodeAutoClaimLeaseKey } from "./node-auto-claim.ts";
import { cellCodedError } from "./repo-cell-errors.ts";
import type { RepoCellAutoClaimAssignment } from "./repo-cell-types.ts";

export interface NodeAutoClaimTaskBasisQuery {
  readonly repoId: string;
  readonly nodeId: string;
  readonly candidateTaskIds: readonly string[];
}

export interface NodeAutoClaimTaskBasis {
  readonly candidates: ReturnType<TaskProjection["list"]>;
  readonly heldTaskIds: readonly string[];
}

/**
 * Narrow active `assigned-to` edges down to the task IDs that can possibly match this claimant
 * under `scope` and `now`, before hydrating any task snapshots. Preserves last-write-wins map
 * semantics when duplicate active edges exist for the same `sourceRef`.
 */
export function selectAutoClaimCandidateTaskIds(input: {
  readonly assignments: readonly RepoCellAutoClaimAssignment[];
  readonly nodeId: string;
  readonly personId: string;
  readonly now: string;
  readonly scope: TaskClaimScope;
}): readonly string[] {
  const { assignments, nodeId, personId, scope } = input;
  const nowMs = Date.parse(input.now);
  const relations = new Map(assignments.map((row) => [row.relation.sourceRef, row.relation] as const));
  const taskIds: string[] = [];
  for (const relation of relations.values()) {
    if (!relation.sourceRef.startsWith("task/")) continue;
    const expiresAt = parseAssignmentExpiry(relation.rationale);
    const expired = expiresAt === null || Date.parse(expiresAt) <= nowMs;
    let matches: boolean;
    if (expired) {
      matches = scope === "startable";
    } else if (relation.targetRef.startsWith("node/")) {
      matches = relation.targetRef.slice("node/".length) === nodeId;
    } else if (relation.targetRef.startsWith("team/")) {
      matches = scope !== "node";
    } else {
      matches = scope !== "node" && relation.targetRef.slice("person/".length) === personId;
    }
    if (matches) taskIds.push(relation.sourceRef.slice("task/".length));
  }
  return taskIds;
}

/**
 * Single projection-cut read backing `repo.tasks.autoClaimCandidates` across SQLite and PostgreSQL:
 * - Hydrates only the pre-filtered `candidateTaskIds` point set (0 task scans when empty).
 * - Scans only indexed active leases (`leaseOnly: true`) and returns task IDs currently held by `nodeId`.
 */
export function readNodeAutoClaimTaskBasisFromProjection(
  projection: Pick<TaskProjectionQueries, "readCut" | "list">,
  query: NodeAutoClaimTaskBasisQuery,
): NodeAutoClaimTaskBasis {
  const pageLimit = storageReadPolicy.defaultValue.pageSizes.standard;
  const uniqueCandidateIds = [...new Set(query.candidateTaskIds)];
  let candidates: ReturnType<TaskProjection["list"]>;
  if (uniqueCandidateIds.length === 0) {
    const cut = projection.readCut();
    candidates = {
      status: cut.status,
      rows: [],
      watermark: cut.watermark,
      sourceRevision: cut.sourceRevision,
      warnings: [],
    };
  } else {
    const rows: ReturnType<TaskProjection["list"]>["rows"][number][] = [];
    const warnings = new Set<ReturnType<TaskProjection["list"]>["warnings"][number]>();
    let lastPage: ReturnType<TaskProjection["list"]> | null = null;
    for (let offset = 0; offset < uniqueCandidateIds.length; offset += pageLimit) {
      const page = projection.list({
        taskIds: uniqueCandidateIds.slice(offset, offset + pageLimit),
        activePackagesOnly: true,
        presentationStatus: false,
        decisionRelationsOnly: true,
      });
      if (page.status !== "ready") return { candidates: page, heldTaskIds: [] };
      lastPage = page;
      rows.push(...page.rows);
      for (const warning of page.warnings) warnings.add(warning);
    }
    candidates = {
      status: lastPage!.status,
      rows,
      watermark: lastPage!.watermark,
      sourceRevision: lastPage!.sourceRevision,
      warnings: [...warnings],
    };
  }

  const heldTaskIds: string[] = [];
  let cursor: string | undefined;
  do {
    const page = projection.list({
      leaseOnly: true,
      presentationStatus: false,
      decisionRelationsOnly: true,
      limit: pageLimit,
      ...(cursor ? { cursor } : {}),
    });
    if (page.status !== "ready") throw cellCodedError("projection_pending", "Task lease projection is not ready.");
    for (const row of page.rows) {
      if (
        nodeAutoClaimLeaseKey({
          repoId: query.repoId,
          taskId: row.taskId,
          nodeId: query.nodeId,
          lease: row.snapshot.lease,
        })
      )
        heldTaskIds.push(row.taskId);
    }
    cursor = page.page?.nextCursor ?? undefined;
  } while (cursor !== undefined);

  return { candidates, heldTaskIds };
}
