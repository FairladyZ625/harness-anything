import {
  readHumanAttention,
  type HumanAttentionPendingItem,
} from "@harness-anything/application/internal/queries/human-attention-read.ts";
import type { CanonicalEventV1 } from "@harness-anything/kernel";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import type { RepoCellBinding, RepoTaskAction } from "./repo-cell-types.ts";
import type { RepoCellOperationalContext } from "./repo-cell-types.ts";

const WAITING_PEER_STATES = ["OPEN", "CLAIMED"] as const;

export function readHumanAttentionAction(
  cell: RepoCellOperationalContext,
  action: RepoTaskAction,
  binding: RepoCellBinding,
) {
  const windowDays = action.windowDays ?? [7, 30];
  if (
    !Array.isArray(windowDays) ||
    windowDays.length === 0 ||
    windowDays.some((days) => !Number.isSafeInteger(days) || Number(days) < 1 || Number(days) > 9999)
  )
    throw cell.cellCodedError("invalid_command", "Human attention --window-days must be between 1 and 9999.");
  if (action.personId !== undefined && (typeof action.personId !== "string" || action.personId.trim() === ""))
    throw cell.cellCodedError("invalid_command", "Human attention --person must be a non-empty person id.");
  const now = cell.now(),
    cut = cell.projection.readCut(),
    personId = typeof action.personId === "string" ? action.personId : undefined,
    windows = windowDays.map(Number),
    maxDays = Math.max(...windows, 30),
    after = new Date(Date.parse(now) - maxDays * 24 * 60 * 60 * 1000).toISOString(),
    events = readWindowEvents(cell, after, cut.sourceRevision),
    pending: HumanAttentionPendingItem[] = [],
    people = new Set<string>(personId === undefined ? [] : [personId]);

  for (const event of events) if (event.actor.executor === null) people.add(event.actor.principal.personId);
  if (personId === undefined) readPersonProfiles(cell, cut.sourceRevision, people);
  readAwaitingRelations(cell, cut.sourceRevision, personId, people, pending);
  readPeerRequests(cell, cut.sourceRevision, people, pending);
  readHumanInboxes(cell, cut.sourceRevision, people, pending);

  const result = readHumanAttention({
    events,
    pending,
    now,
    ...(personId === undefined ? { personIds: [...people] } : { personId }),
    windowDays: windows,
  });
  return cell.readResult(
    cell.operationId(action, binding, cell.input.repoId, cut.sourceRevision),
    result,
    cut.sourceRevision,
    null,
    cut,
  );
}

function readPersonProfiles(cell: RepoCellOperationalContext, sourceRevision: number, people: Set<string>): void {
  for (const person of cell.projection.listEntities("person"))
    if (person.freshness !== "orphaned" && person.id !== "") people.add(person.id);
  requireReadCut(cell.projection.readCut().sourceRevision, sourceRevision, "person profile");
}

function readWindowEvents(cell: RepoCellOperationalContext, after: string, sourceRevision: number): CanonicalEventV1[] {
  const events: CanonicalEventV1[] = [];
  let afterRevision = 0;
  while (true) {
    const page = cell.projection.readEventList({
      after,
      afterRevision,
      revisionBound: sourceRevision + 1,
      order: "asc",
      limit: storageReadPolicy.defaultValue.pageSizes.standard,
    });
    for (const row of page.rows) {
      const event = cell.store.readEvent(row.opId);
      if (event !== null) events.push(event);
    }
    if (!page.hasMore) return events;
    const nextRevision = Number(page.nextCursor);
    if (!Number.isSafeInteger(nextRevision) || nextRevision <= afterRevision)
      throw cell.cellCodedError("invalid_projection_cursor", "Human attention event paging did not advance.");
    afterRevision = nextRevision;
  }
}

function readAwaitingRelations(
  cell: RepoCellOperationalContext,
  sourceRevision: number,
  personId: string | undefined,
  people: Set<string>,
  pending: HumanAttentionPendingItem[],
): void {
  let cursor: string | undefined;
  do {
    const read = cell.projection.readRelationQuery({
      relationType: "awaits",
      state: "active",
      ...(personId === undefined ? {} : { target: `person/${personId}` }),
      limit: storageReadPolicy.defaultValue.pageSizes.standard,
      ...(cursor === undefined ? {} : { cursor }),
    });
    requireReadCut(read.sourceRevision, sourceRevision, "awaits");
    if (read.status === "pending") throw cell.cellCodedError("projection_pending", "awaits projection is not ready.");
    for (const relation of read.rows) {
      const targetPersonId = /^person\/(.+)$/u.exec(relation.targetRef)?.[1];
      if (!targetPersonId) continue;
      people.add(targetPersonId);
      pending.push({
        personId: targetPersonId,
        bucket: /^(?:decision|execution)\//u.test(relation.sourceRef) ? "adjudicationReview" : "awaits",
      });
    }
    cursor = read.page?.nextCursor ?? undefined;
  } while (cursor !== undefined);
}

function readPeerRequests(
  cell: RepoCellOperationalContext,
  sourceRevision: number,
  people: Set<string>,
  pending: HumanAttentionPendingItem[],
): void {
  for (const state of WAITING_PEER_STATES) {
    let cursor: string | undefined;
    do {
      const read = cell.projection.readPeerRequests({
        by: "list",
        state,
        limit: storageReadPolicy.defaultValue.pageSizes.standard,
        ...(cursor ? { cursor } : {}),
      });
      requireReadCut(read.sourceRevision, sourceRevision, "PeerRequest");
      if (read.status === "pending")
        throw cell.cellCodedError("projection_pending", "PeerRequest projection is not ready.");
      for (const request of read.requests) {
        people.add(request.to.personId);
        pending.push({ personId: request.to.personId, bucket: "peerRequest" });
      }
      cursor = read.nextCursor ?? undefined;
    } while (cursor !== undefined);
  }
}

function readHumanInboxes(
  cell: RepoCellOperationalContext,
  sourceRevision: number,
  people: ReadonlySet<string>,
  pending: HumanAttentionPendingItem[],
): void {
  for (const personId of people) {
    for (const status of ["pending", "claimed"] as const) {
      let cursor: string | undefined;
      do {
        const read = cell.projection.readInbox({
          by: "queue",
          inboxId: `person:${personId}`,
          consumerKind: "interactive_watch",
          status,
          limit: storageReadPolicy.defaultValue.pageSizes.standard,
          ...(cursor === undefined ? {} : { cursor }),
        });
        requireReadCut(read.sourceRevision, sourceRevision, "Inbox");
        if (read.status === "pending")
          throw cell.cellCodedError("projection_pending", "Inbox projection is not ready.");
        pending.push(...Array.from({ length: read.items.length }, () => ({ personId, bucket: "inbox" as const })));
        cursor = read.nextCursor ?? undefined;
      } while (cursor !== undefined);
    }
  }
}

function requireReadCut(actual: number, expected: number, source: string): void {
  if (actual !== expected) throw new Error(`${source} projection read crossed the human attention snapshot cut.`);
}
