import {
  CANONICAL_EVENT_PAGE_SCHEMA,
  CanonicalEventReadError,
  type CanonicalEventPage,
  type CanonicalEventReadRequest,
  type CanonicalEventStore,
} from "@harness-anything/kernel";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";

/** Replay the same bounded, committed canonical batch used for projection catch-up. */
export function readCanonicalEventPage(
  store: Pick<CanonicalEventStore, "readBatch">,
  repoId: string,
  { afterRevision, limit }: CanonicalEventReadRequest,
): CanonicalEventPage {
  const { events, sourceRevision: headRevision, done } = store.readBatch(String(afterRevision), limit);
  if (afterRevision > headRevision)
    throw new CanonicalEventReadError(
      "invalid_cursor",
      `Canonical event cursor ${afterRevision} is ahead of head revision ${headRevision}.`,
    );
  const page: CanonicalEventPage = {
    schema: CANONICAL_EVENT_PAGE_SCHEMA,
    ok: true,
    repoId,
    events,
    headRevision,
    nextAfterRevision: events.at(-1)?.workspaceRevision ?? afterRevision,
    hasMore: !done,
  };
  // A lone event always advances the cursor, even if it exceeds the byte budget.
  if (events.length < 2) return page;
  // The full batch cursor bounds the envelope size of every prefix. Count only as far as the first overflow.
  let bytes = Buffer.byteLength(JSON.stringify({ ...page, events: [] }));
  for (const [index, event] of events.entries()) {
    bytes += Buffer.byteLength(JSON.stringify(event)) + (index === 0 ? 0 : 1);
    if (bytes > storageReadPolicy.defaultValue.canonicalEventPageMaxBytes) {
      const prefix = events.slice(0, Math.max(1, index));
      return { ...page, events: prefix, nextAfterRevision: prefix.at(-1)!.workspaceRevision, hasMore: true };
    }
  }
  return page;
}
