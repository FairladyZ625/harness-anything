import { parseDocWriteIntent, type LedgerCutIdentity } from "@harness-anything/kernel";
import { recycleClaims } from "./doc-sync-details.ts";
import type { RepoTaskAction } from "./repo-cell-types.ts";

export { adjudicateDocIntent } from "./doc-sync-adjudication.ts";
export type { DocIntentAdjudication, DocIntentChannel } from "./doc-sync-adjudication.ts";
export {
  DOC_COMMAND_FRAME_MAX_BYTES,
  isDocAction,
  publishTaskArtifact,
  runArtifactAdd,
  runDocAction,
} from "./doc-sync-command-actions.ts";
export type { ArtifactAddReceipt, DocSettlementReceipt } from "./doc-sync-command-actions.ts";
export { claimBytes, recycleClaims } from "./doc-sync-details.ts";
export { rejectDocSyncAction } from "./doc-sync-files.ts";
export { archiveRuntimeDispatch, publishVerticalScriptChanges } from "./doc-sync-publication.ts";
export type { RuntimeDispatchArchive } from "./doc-sync-publication.ts";
export { listProjectedTaskDocuments, readDocReceipt, readProjectedDocument } from "./doc-sync-reads.ts";

/**
 * Recycle any staged doc claims carried on `action.docChanges` and return a shallow copy
 * without `docChanges` or `mirrorBaseCut` so lifecycle handlers do not trigger doc-sync lease checks.
 */
export function stripRecycledActionDocChanges(
  target: {
    readonly rootDir: string;
    readonly input: { readonly repoId: string };
    readonly store: { currentCut(): LedgerCutIdentity };
  },
  action: RepoTaskAction,
): RepoTaskAction {
  if (Array.isArray(action.docChanges) && action.docChanges.length > 0) {
    const intent = parseDocWriteIntent(
      {
        schema: "doc-write-intent/v1",
        executionId: null,
        baseLedgerSha: target.store.currentCut(),
        changes: action.docChanges,
      },
      target.input.repoId,
    );
    recycleClaims(target.rootDir, intent);
  }
  const { docChanges: _droppedDocs, mirrorBaseCut: _droppedBase, ...cleaned } = action;
  return cleaned as RepoTaskAction;
}
