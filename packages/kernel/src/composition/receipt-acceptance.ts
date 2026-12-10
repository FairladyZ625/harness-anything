import { setTimeout as delay } from "node:timers/promises";
import {
  isReceiptAcceptanceStorage,
  receiptWaitPredicates,
  unsatisfiedReceiptPredicates,
  type ReceiptAcceptanceStorage,
  type ReceiptWaitPredicate,
} from "../domain/receipt-acceptance.ts";
import type { CanonicalEventStore } from "../ports/task-event-store.ts";
import type { ReceiptAcceptanceFields, ReceiptConsumerCut, ReceiptFacet } from "../domain/receipt-acceptance.ts";
import type { WriteReceiptDraft } from "../domain/receipt-domain-registry.ts";
import type { TaskProjection } from "../ports/task-projection.ts";

type AcceptedCommandOutcome = NonNullable<ReturnType<CanonicalEventStore["readCommandOutcome"]>> & {
  readonly status: "accepted_durable";
  readonly firstRevision: number;
  readonly lastRevision: number;
};

/** Resolve only a committed command with its complete acceptance interval. */
export function readAcceptedCommandOutcome(
  store: CanonicalEventStore,
  opId: string,
  fallbackRevision?: number,
): AcceptedCommandOutcome | null {
  const outcome = readCommandOutcome(store, opId);
  if (outcome?.status === "accepted_durable" && outcome.firstRevision !== null && outcome.lastRevision !== null)
    return outcome as AcceptedCommandOutcome;
  if (outcome?.status === "rejected") return null;

  // Query-only adapters may expose accepted events without the command-outcome index.
  const revision = fallbackRevision ?? outcome?.lastRevision ?? outcome?.firstRevision;
  const event =
    (typeof store.readEvent === "function" ? store.readEvent(opId) : null) ??
    (revision === undefined || revision === null ? null : (store.readEventAtRevision?.(revision) ?? null));
  return event?.opId === opId
    ? {
        opId: event.opId,
        status: "accepted_durable",
        firstRevision: event.workspaceRevision,
        lastRevision: event.workspaceRevision,
        recordedAt: event.occurredAt,
        memberOpIds: [event.opId],
      }
    : null;
}

function readCommandOutcome(store: CanonicalEventStore, opId: string) {
  return typeof store.readCommandOutcome === "function" ? store.readCommandOutcome(opId) : null;
}

/** Query the accepting database after execution; draft outcomes never certify durability. */
export function attachReceiptAcceptance<R extends WriteReceiptDraft>(
  receipt: R,
  store: CanonicalEventStore,
  projection: TaskProjection,
): R & ReceiptAcceptanceFields {
  const outcome = readAcceptedCommandOutcome(store, receipt.opId, receipt.revision ?? receipt.proof?.committedRevision);
  const follower = store.followerStatus?.();
  const pending = { state: "pending", cut: null } as const;
  const empty = {
    ...("worktreeVisible" in receipt ? { worktreeVisible: false } : {}),
    ...("canonicalVisible" in receipt ? { canonicalVisible: false } : {}),
    acceptance: null,
    projection: pending,
    ...(follower?.git ? { git: { ...pending, commitSha: null } } : {}),
    worktree: pending,
    replica: { state: "not_configured", cut: null },
  } as const;
  // A rejected invocation may reuse an operation id belonging to an older accepted intent.
  // Observing that older outcome must not turn this rejection into a successful write.
  const { git: _draftGit, cut: _cut, commitSha: _commitSha, proof: _proof, ...unprovenReceipt } = receipt;
  if (receipt.outcome === "op_rejected")
    return { ...unprovenReceipt, ...empty, status: "rejected" } as R & ReceiptAcceptanceFields;
  if (!outcome) {
    // A draft that wrote nothing (no_changes) has no command to verify: it settles as a determinate
    // no-write rather than unknown or rejected, and keeps the ledger revision it observed as the caller's anchor.
    const rejected = readCommandOutcome(store, receipt.opId)?.status === "rejected",
      // A writer whose effect never reaches the ledger (a runtime steer that only appends to the
      // dispatch stream) declares that on its own receipt. That effect is already done, so judging
      // it against an absent command outcome would turn a successful write into an unknown one.
      // Only an applied draft can claim it: settled_no_write is defined for applied/no_changes, and
      // a pending draft has not finished the work that claim would report as settled.
      declaredNoWrite = receipt.status === "settled_no_write" && receipt.outcome === "applied",
      noWrite = rejected || receipt.outcome === "no_changes" || declaredNoWrite;
    const { revision: _revision, ...unaccepted } = unprovenReceipt;
    return {
      ...(noWrite ? unprovenReceipt : unaccepted),
      ...empty,
      status: rejected ? "rejected" : noWrite ? "settled_no_write" : "unknown",
      ...(receipt.outcome === "applied" && !declaredNoWrite
        ? { outcome: "indeterminate", code: "acceptance_unknown", origin: "daemon" }
        : {}),
    } as R & ReceiptAcceptanceFields;
  }
  const lastOpId = outcome.memberOpIds.at(-1)!;
  const event = store.readEvent?.(lastOpId) ?? store.readEventAtRevision?.(outcome.lastRevision) ?? null;
  if (!event || event.opId !== lastOpId) throw new Error("committed command outcome has no final event");
  const { repoId, revision, headDigest } = store.publication(event).cut,
    metadata = store.ledgerMetadata(),
    generation = metadata.generation,
    storage = resolveAcceptanceStorage(store, metadata.storage);
  if (generation !== 1 && generation !== 2 && generation !== 3) throw new Error("store generation is invalid");
  const acceptedCut: ReceiptConsumerCut = { repoId, revision, headDigest, generation };
  const facet = (value: typeof follower.worktree, coversAcceptance: boolean): ReceiptFacet => ({
    state: value.status === "verified" && !coversAcceptance ? "pending" : value.status,
    cut: coversAcceptance && value.cut ? { ...value.cut, generation } : null,
    ...(value.reason ? { reason: value.reason } : {}),
  });
  const gitCoversAcceptance =
    follower.git?.status === "verified" &&
    follower.git.cut !== null &&
    follower.git.cut.repoId === acceptedCut.repoId &&
    follower.git.cut.revision >= acceptedCut.revision;
  const worktreeCoversAcceptance =
    follower.worktree.status === "verified" &&
    follower.worktree.cut !== null &&
    follower.worktree.cut.repoId === acceptedCut.repoId &&
    follower.worktree.cut.revision >= acceptedCut.revision;
  const projected = projection.readCut();
  const visible = projected.watermark >= outcome.lastRevision;
  const gitCommitSha = gitCoversAcceptance ? follower.git.commitSha : null;
  // An artifact-only submission has no delivery commit even after its ledger event reaches Git.
  const artifactOnlySubmission =
    event.schema === "task-event/v1" &&
    event.type === "execution_submitted" &&
    event.payload.execution.submission?.commitSha === null;
  const { git: _git, rejectionExplanation: _rejectionExplanation, ...acceptedReceipt } = receipt;
  return {
    ...acceptedReceipt,
    ...("worktreeVisible" in receipt ? { worktreeVisible: worktreeCoversAcceptance } : {}),
    ...("canonicalVisible" in receipt ? { canonicalVisible: visible } : {}),
    status: "accepted_durable",
    acceptance: {
      storage,
      durability: "local_fsync",
      recordedAt: outcome.recordedAt,
      revisionFrom: outcome.firstRevision,
      revisionTo: outcome.lastRevision,
      memberOpIds: outcome.memberOpIds,
      cut: acceptedCut,
    },
    projection: { state: visible ? "verified" : "pending", cut: visible ? acceptedCut : null },
    ...(follower.git ? { git: { ...facet(follower.git, gitCoversAcceptance), commitSha: gitCommitSha } } : {}),
    worktree: facet(follower.worktree, worktreeCoversAcceptance),
    replica: empty.replica,
    outcome:
      receipt.outcome === "no_changes"
        ? "no_changes"
        : receipt.outcome === "queued"
          ? "queued"
          : visible
            ? "applied"
            : "pending",
    revision: outcome.lastRevision,
    evidence: receipt.evidence ?? `${storage}-command:${outcome.opId}`,
    visibility: "center",
    proof: {
      committedRevision: outcome.lastRevision,
      appliedCut: visible ? outcome.lastRevision : projected.watermark,
      durable: true,
      canonicalVisible: visible,
      worktreeVisible: worktreeCoversAcceptance,
    },
    cut: {
      repoId: acceptedCut.repoId,
      revision: acceptedCut.revision,
      headDigest: acceptedCut.headDigest,
      opId: event.opId,
    },
    commitSha: artifactOnlySubmission ? null : gitCommitSha,
  } as R & ReceiptAcceptanceFields;
}

export async function waitForReceiptAcceptance<R extends WriteReceiptDraft>(
  read: () => R & ReceiptAcceptanceFields,
  predicates: unknown,
  timeoutMs: unknown,
  signal?: AbortSignal,
  settlePendingMaterialization?: () => Promise<void>,
): Promise<R & ReceiptAcceptanceFields> {
  if (
    !Array.isArray(predicates) ||
    predicates.length === 0 ||
    !predicates.every((value) => (receiptWaitPredicates as readonly unknown[]).includes(value))
  )
    throw Object.assign(
      new Error("Use accepted_durable, projection_visible, git_verified, worktree_visible, or replica_verified."),
      { code: "unsupported_wait_condition" },
    );
  const timeout = timeoutMs ?? 5000;
  if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 0 || timeout > 60_000)
    throw Object.assign(new Error("Receipt wait timeout must be 0–60000 ms."), { code: "invalid_command" });
  const requested = predicates as ReceiptWaitPredicate[],
    evaluate = (receipt: R & ReceiptAcceptanceFields) => {
      const unavailable = requested.find((predicate) =>
        predicate === "git_verified"
          ? !receipt.git
          : predicate === "replica_verified" && receipt.replica.state === "not_configured",
      );
      if (unavailable)
        throw Object.assign(new Error(`${unavailable} is not configured for this receipt.`), {
          code: "unsupported_wait_condition",
        });
      return unsatisfiedReceiptPredicates(receipt, requested);
    },
    deadline = performance.now() + timeout;
  let receipt = read(),
    unsatisfied = evaluate(receipt);
  if (
    unsatisfied.length > 0 &&
    receipt.status !== "rejected" &&
    receipt.status !== "settled_no_write" &&
    performance.now() < deadline
  ) {
    // The writer's pending follower settlement is the only in-process signal that advances these
    // facets; await it once, raced against the caller's deadline, instead of rebuilding the
    // receipt on a fixed poll tick.
    await Promise.race([
      settlePendingMaterialization?.() ?? Promise.resolve(),
      delay(Math.max(1, deadline - performance.now()), undefined, { signal }),
    ]);
    receipt = read();
    unsatisfied = evaluate(receipt);
  }
  return { ...receipt, wait: { state: unsatisfied.length ? "timed_out" : "satisfied", unsatisfied } };
}

function resolveAcceptanceStorage(store: CanonicalEventStore, declared: unknown): ReceiptAcceptanceStorage {
  if (declared !== undefined) {
    if (isReceiptAcceptanceStorage(declared)) return declared;
    throw new Error(`store storage backend is invalid: ${String(declared)}`);
  }
  if (typeof store.canonicalRef === "string") {
    if (store.canonicalRef.startsWith("postgres:") || store.canonicalRef.startsWith("pglite:")) return "postgres";
    if (store.canonicalRef.startsWith("sqlite:")) return "sqlite";
  }
  throw new Error("store storage backend is missing or invalid");
}
// @slice-activation kernel receipt settlement is consumed by daemon write receipt composition.
