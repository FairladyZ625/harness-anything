import type { CanonicalEventV1 } from "@harness-anything/kernel";
import type { RepoCellOpenInput, RepoCellStatus } from "./repo-cell-types.ts";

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

/** Observe successful synchronous commits, including all members of an atomic publication.
 * A new store, a gap or a rewind loses the proof that every intervening event was harmless. */
export function trackPollEligibility(open: RepoCellOpenInput["canonicalWriter"]) {
  let revision: number | undefined;
  let version = 0;
  const canonicalWriter: RepoCellOpenInput["canonicalWriter"] =
    open &&
    ((options) => {
      const writer = open(options);
      revision = undefined;
      version++;
      return {
        ...writer,
        append(bundle, preparation) {
          const receipt = writer.append(bundle, preparation);
          const preceding = bundle.preceding ?? [];
          if (
            revision === undefined ||
            receipt.revision !== revision + preceding.length + 1 ||
            !preservesCandidates(receipt.event) ||
            !preceding.every(({ event }) => preservesCandidates(event))
          )
            version++;
          revision = receipt.revision;
          return receipt;
        },
      };
    });
  return {
    canonicalWriter,
    publish(status: RepoCellStatus): PollStatus {
      if (revision !== status.ledgerRevision) {
        revision = status.ledgerRevision;
        version++;
      }
      return { ...status, pollEligibilityVersion: version };
    },
  };
}
