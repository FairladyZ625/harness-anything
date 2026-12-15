import type { CanonicalEventStore, CanonicalEventV1 } from "@harness-anything/kernel";
import type { RepoCellStatus } from "./repo-cell-types.ts";

// Private writer -> host status metadata. Ledger consumers still see the actual revision.
export type PollStatus = RepoCellStatus & { readonly pollEligibilityVersion?: number };

function preservesCandidates(event: CanonicalEventV1): boolean {
  if (event.schema === "agent-runtime-event/v1" && event.type === "runtime_session_liveness_changed") {
    // A heartbeat changes process observation only. Both running and unknown without
    // an outcome block rework. Stop/control carriers and future payloads invalidate.
    return Object.keys(event.payload).every((key) => key === "runtimeSessionId" || key === "liveness");
  }
  if (event.schema === "kb-document-event/v1") return event.type === "kb_document_upserted";
  if (event.schema !== "fact-event/v1" || event.taskId !== undefined || event.payload.supersedes) return false;
  // Linked facts can project relations. Only standalone Fact writes are independent.
  return (
    event.type === "fact_recorded" ||
    event.type === "fact_reclassified" ||
    event.type === "fact_archived" ||
    event.type === "fact_unarchived"
  );
}

// Each guarded store owns one cut. Allocate distinct tokens even when an in-place
// recovery replaces the store at exactly the same revision and writer generation.
const cuts = new WeakMap<CanonicalEventStore, { revision: number; version: number }>();
let nextVersion = 0;

export function pollStatus(store: CanonicalEventStore, status: RepoCellStatus): PollStatus {
  const revision = status.ledgerRevision;
  if (revision === undefined || !status.projectionReadable) {
    cuts.delete(store);
    return status;
  }
  let cut = cuts.get(store);
  if (cut?.revision !== revision) {
    cut = { revision, version: ++nextVersion };
    cuts.set(store, cut);
  }
  return { ...status, pollEligibilityVersion: cut.version };
}

/** Observe only a successful synchronous receipt. The whole publication must be independent. */
export function observePollCommit(
  store: CanonicalEventStore,
  bundle: Parameters<CanonicalEventStore["append"]>[0],
  receipt: ReturnType<CanonicalEventStore["append"]>,
) {
  const cut = cuts.get(store);
  if (cut) {
    const preceding = bundle.preceding ?? [];
    if (
      receipt.revision !== cut.revision + preceding.length + 1 ||
      !preservesCandidates(receipt.event) ||
      !preceding.every(({ event }) => preservesCandidates(event))
    )
      cut.version = ++nextVersion;
    cut.revision = receipt.revision;
  }
  return receipt;
}
