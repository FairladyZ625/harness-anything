import type { AuthorizationDecision, WriteReceiptDraft } from "@harness-anything/kernel";
import { domainConflict } from "@harness-anything/kernel/internal/domain/errors.ts";

export function noChanges(input: {
  readonly opId: string;
  readonly revision: number;
  readonly evidence: string;
  readonly headRevision?: number;
  readonly authorizationDecision?: AuthorizationDecision;
  readonly relationId?: string;
  readonly origin?: string;
}): WriteReceiptDraft {
  return {
    outcome: "no_changes",
    code: "no_changes",
    origin: input.origin ?? "entity-action",
    opId: input.opId,
    revision: input.revision,
    evidence: input.evidence,
    visibility: "center",
    proof: {
      committedRevision: input.revision,
      appliedCut: input.headRevision ?? input.revision,
      durable: true,
      canonicalVisible: true,
      worktreeVisible: input.relationId ? null : true,
    },
    ...(input.authorizationDecision ? { authorizationDecision: input.authorizationDecision } : {}),
    ...(input.relationId ? { relationId: input.relationId } : {}),
  } as WriteReceiptDraft;
}

/**
 * A command's own guard rejected it. A stale aggregate fence is typed as a domain conflict so the
 * writer answers only this command; every other code stays a plain coded rejection.
 */
export function reject(code: string, message: string): never {
  if (code === "revision_conflict" || code === "version_conflict") domainConflict(code, message);
  throw Object.assign(new Error(message), { code });
}
