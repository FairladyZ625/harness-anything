import { taskIncludedByNodeMaterializationPolicy } from "@harness-anything/kernel/internal/domain/task-wip-policy.ts";
import { canonicalDocumentRetirements } from "@harness-anything/kernel/internal/ports/canonical-document-claims.ts";
import { TASK_PROGRESS_POLICY_ID } from "@harness-anything/kernel/internal/domain/task-progress-event.ts";
import type { WriteFence } from "../durable-file.ts";
import {
  isTaskEvent,
  ledgerCommitSha,
  type CanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { isTaskBootstrapEvent } from "@harness-anything/kernel/internal/domain/task-bootstrap-event.ts";
import type { LedgerCutIdentity } from "@harness-anything/kernel/internal/domain/write-chain.contract.ts";
import type { HarnessLayout } from "@harness-anything/kernel/internal/layout/index.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { decisionDirectoryFiles } from "./decision-directory-settlement.ts";
import { ledgerAuthoredPath, ledgerGitPath, type LedgerGitLayout } from "./ledger-git-layout.ts";
import {
  alignFollowerIndex,
  localGitObjectRefStore,
  localGitObjectRefStoreAsync,
  localGitWorktreeSettlement,
} from "./local-version-control-system.ts";
import { openSqliteEventStore } from "./sqlite-event-store.ts";
import {
  followerFiles,
  followerFilesFromDocumentHeads,
  publicationDigest,
  readPendingEvents,
  settleVisibleChange,
  worktreeFingerprint,
} from "./sqlite-task-event-publication.ts";
import {
  TaskEventStoreError,
  type EventPublicationKillpoint,
  type MaterializationReceipt,
  type MaterializationSettlement,
  type PublicationDelete,
  type PublicationWrite,
} from "@harness-anything/kernel/internal/ports/task-event-store.ts";

/** The live store state the operator-facing materialize requests read and settle through. */
export interface MaterializeStoreContext {
  readonly repoId: string;
  readonly killpoint?: (point: EventPublicationKillpoint) => void;
  readonly withFence?: WriteFence;
  readonly cut: () => LedgerCutIdentity;
  readonly ledger: () => LedgerGitLayout;
  readonly authoredRef: () => string;
  readonly sqlite: ReturnType<typeof openSqliteEventStore>;
  readonly readContent: (sha256: string) => Uint8Array | null;
  readonly readMaterializationDocuments?: (
    includePolicySkippedPaths?: readonly string[],
    afterRevision?: number,
    expectedRevision?: number,
    previouslyMaterializedPaths?: readonly string[],
    reconcileNodePolicy?: boolean,
  ) =>
    | readonly {
        readonly path: string;
        readonly retired?: boolean;
        readonly blobSha256: string;
        readonly size: number;
        readonly mediaType: string;
        readonly policyId: string | null;
      }[]
    | null;
  readonly acceptedWorktree: Map<string, { readonly fingerprint: string; readonly preserve: boolean }>;
  readonly worktreeConflicts: Map<string, string>;
  readonly layout: () => HarnessLayout;
}

/**
 * The classification a whole-closure pass settles by: what it would overwrite — keeping the operator's bytes as
 * conflict copies for targets an accepted event laid down — what it would recreate because it is missing, and what
 * it must leave to a concurrent local edit. The settling pass and the preview share it, so a preview cannot drift
 * from the pass it previews.
 */
export function planFollowerSettlement(
  acceptedWorktree: ReadonlyMap<string, { readonly fingerprint: string; readonly preserve: boolean }>,
  currentLedger: LedgerGitLayout,
  files: readonly (PublicationWrite | PublicationDelete)[],
  baseline: ReadonlyMap<string, string>,
  restoreMissing: boolean,
): {
  readonly eligible: readonly (PublicationWrite | PublicationDelete)[];
  readonly conflicts: readonly string[];
  readonly preserve: ReadonlySet<string>;
  readonly missing: ReadonlySet<string>;
  readonly permitted: ReadonlyMap<string, string>;
} {
  const permitted = new Map(baseline),
    preserve = new Set<string>(),
    missing = new Set<string>(),
    conflicts: string[] = [];
  for (const [logical, accepted] of acceptedWorktree) {
    const target = ledgerGitPath(currentLedger, logical);
    if (
      !baseline.has(target) ||
      worktreeFingerprint(localGitWorktreeSettlement.readNode(`${currentLedger.rootDir}/${target}`)) !==
        accepted.fingerprint
    )
      continue;
    permitted.set(target, accepted.fingerprint);
    if (accepted.preserve && baseline.get(target) !== accepted.fingerprint) preserve.add(target);
  }
  const eligible = files.filter((file) => {
    const target = "target" in file ? file.target : file.delete,
      settled = settledFingerprint(file);
    if (!restoreMissing && baseline.get(target) === settled && permitted.get(target) === settled) return false;
    const current = worktreeFingerprint(localGitWorktreeSettlement.readNode(`${currentLedger.rootDir}/${target}`));
    if (current === "missing" && (restoreMissing || !permitted.has(target))) permitted.set(target, "missing");
    if (current === settled) return false;
    if (current === permitted.get(target)) {
      if (current === "missing") missing.add(target);
      return true;
    }
    conflicts.push(target);
    return false;
  });
  return { eligible, conflicts, preserve, missing, permitted };
}

/**
 * Receipt rows for the targets a plan settled (or, for a preview, would settle); the manifest is
 * bookkeeping, not a document.
 */
export function settlementRows(
  currentLedger: LedgerGitLayout,
  plan: ReturnType<typeof planFollowerSettlement>,
  settled: ReadonlySet<string>,
  copies: ReadonlyMap<string, string>,
): readonly MaterializationSettlement[] {
  return plan.eligible.flatMap((file) => {
    const target = "target" in file ? file.target : file.delete;
    if (!settled.has(target) || target === ledgerGitPath(currentLedger, "events/segments/manifest.json")) return [];
    return [
      {
        path: ledgerAuthoredPath(currentLedger, target),
        action: plan.missing.has(target)
          ? ("restore" as const)
          : "target" in file
            ? ("overwrite" as const)
            : ("delete" as const),
        copy: copies.has(target) ? ledgerAuthoredPath(currentLedger, copies.get(target)!) : null,
      },
    ];
  });
}

export function listParentTreePaths(ledger: LedgerGitLayout, authoredRef: string, parent?: string): readonly string[] {
  const commit = parent ?? localGitObjectRefStore.resolveCommit(ledger.rootDir, authoredRef);
  return localGitObjectRefStore
    .listTree(ledger.rootDir, commit, [ledgerGitPath(ledger, "").replace(/\/$/u, "") || "."])
    .map(({ target }) => ledgerAuthoredPath(ledger, target));
}

export async function listParentTreePathsAsync(
  ledger: LedgerGitLayout,
  authoredRef: string,
  parent?: string,
): Promise<readonly string[]> {
  const commit = parent ?? (await localGitObjectRefStoreAsync.resolveCommit(ledger.rootDir, authoredRef));
  return (
    await localGitObjectRefStoreAsync.listTree(ledger.rootDir, commit, [
      ledgerGitPath(ledger, "").replace(/\/$/u, "") || ".",
    ])
  ).map(({ target }) => ledgerAuthoredPath(ledger, target));
}

/**
 * The closure file read every materialize mode shares — the whole-cut settling pass, its preview, and a
 * named-path restore — so each operator-facing selection classifies the same files the pass would settle.
 * The cut comes from the caller because every mode already holds it: computing it here would hash the
 * ledger head a second time on every write the settling pass follows.
 */
export function closureFiles(
  context: MaterializeStoreContext,
  accepted: LedgerCutIdentity,
  from: number,
  includePolicySkippedPaths: readonly string[] = [],
  skipUnchanged = false,
  reconcileNodePolicy = false,
  preserveExistingOnly = false,
  precomputedParentPaths?: readonly string[],
): {
  readonly events: readonly CanonicalEventV1[];
  readonly files: readonly (PublicationWrite | PublicationDelete)[];
  readonly recoveredBaseline?: ReadonlyMap<string, string>;
} {
  const currentLedger = context.ledger(),
    needsTreePaths = (Boolean(context.readMaterializationDocuments) && from === 0) || skipUnchanged,
    existingPaths =
      precomputedParentPaths !== undefined
        ? needsTreePaths
          ? precomputedParentPaths
          : []
        : needsTreePaths
          ? listParentTreePaths(currentLedger, context.authoredRef())
          : [];
  return context.sqlite.readSnapshot(() => {
    const pending = from === 0 ? [] : readPendingEvents(context.sqlite, from, accepted.revision);
    // Creation owns a new planned package, included by both disk-enabled node policies.
    // The append boundary already validates its claims; no prior terminal owner can be released.
    if (
      from > 0 &&
      pending.length &&
      pending.every(
        (event) =>
          (isTaskBootstrapEvent(event) || (isTaskEvent(event) && event.type === "task_created")) &&
          taskIncludedByNodeMaterializationPolicy("in_flight", event.payload.task),
      )
    )
      return {
        events: pending,
        files: followerFiles(
          currentLedger,
          pending,
          context.readContent,
          accepted,
          context.sqlite.metadata().generation,
        ),
      };
    const unchangedPaths = new Set(skipUnchanged ? existingPaths : []),
      existingPathSet = new Set(existingPaths),
      recoveredBaseline = new Map<string, string>(),
      previouslyMaterializedManagedPaths =
        context.readMaterializationDocuments && from === 0
          ? existingPaths.filter(
              (path) => projectionManagedPath(path) && context.sqlite.documentHead(path) !== undefined,
            )
          : [];
    if (context.readMaterializationDocuments && from === 0) {
      for (const logical of decisionDirectoryFiles(context.layout().decisionsRoot)) {
        if (existingPathSet.has(logical)) continue;
        const head = context.sqlite.documentHead(logical, true);
        if (!head || head === "retired") continue;
        const target = ledgerGitPath(currentLedger, logical),
          node = localGitWorktreeSettlement.readNode(`${currentLedger.rootDir}/${target}`);
        if (!node || node.mode !== "100644") continue;
        const matches =
          node.sha256 === head.sha256 ||
          (logical.endsWith(".md") && sha256Text(node.body.replace(/\r\n?/gu, "\n")) === head.sha256);
        if (!matches) continue;
        previouslyMaterializedManagedPaths.push(logical);
        recoveredBaseline.set(target, worktreeFingerprint(node));
      }
    }
    const projectionDocuments = context.readMaterializationDocuments?.(
      includePolicySkippedPaths,
      from > 0 ? from : undefined,
      accepted.revision,
      previouslyMaterializedManagedPaths,
      reconcileNodePolicy,
    );
    if (context.readMaterializationDocuments && projectionDocuments === null)
      throw new TaskEventStoreError(
        "publication_indeterminate",
        "materialization projection has not reached the accepted cut",
      );
    if (projectionDocuments !== undefined && projectionDocuments !== null) {
      const events = pending,
        previousPaths = new Set(previouslyMaterializedManagedPaths),
        indexed = new Map(
          projectionDocuments
            .filter((document) => !preserveExistingOnly || previousPaths.has(document.path))
            .map((document) => [
              document.path,
              {
                sha256: document.retired ? null : document.blobSha256,
                size: document.retired ? null : document.size,
                nodeKind: "file" as const,
              },
            ]),
        ),
        staleManagedHeads = previouslyMaterializedManagedPaths
          .filter((path) => !indexed.has(path))
          .map((path) => ({ path, sha256: null, size: null, nodeKind: null })),
        heads = [
          ...[...indexed].map(([path, value]) => ({
            path,
            ...value,
            nodeKind: (() => {
              const head = context.sqlite.documentHead(path);
              return head && head !== "retired" ? head.nodeKind : ("file" as const);
            })(),
          })),
          ...staleManagedHeads,
          ...events
            .flatMap((event) => canonicalDocumentRetirements(event))
            .filter(({ path }) => !indexed.has(path))
            .map(({ path }) => ({ path, sha256: null, size: null, nodeKind: null })),
        ];
      const files = followerFilesFromDocumentHeads(
        currentLedger,
        heads.filter((head) => head.sha256 === null || !unchangedPaths.has(head.path)),
        context.readContent,
        accepted,
        context.sqlite.metadata().generation,
      );
      return { events: from === 0 ? bootstrapBaselineEvents(context, files) : events, files, recoveredBaseline };
    }
    if (from === 0) {
      const files = followerFilesFromDocumentHeads(
        currentLedger,
        context.sqlite.documentHeads().filter((head) => head.sha256 === null || !unchangedPaths.has(head.path)),
        context.readContent,
        accepted,
        context.sqlite.metadata().generation,
      );
      return { events: bootstrapBaselineEvents(context, files), files };
    }
    const events = pending;
    return {
      events,
      files: followerFiles(currentLedger, events, context.readContent, accepted, context.sqlite.metadata().generation),
    };
  });
}

/** Birth preimages are one indexed point per current Task, not a replay of its history. */
function bootstrapBaselineEvents(
  context: MaterializeStoreContext,
  files: readonly (PublicationWrite | PublicationDelete)[],
): readonly CanonicalEventV1[] {
  const tasks = new Set(
    files.flatMap((file) =>
      "target" in file && /\/task-contract\.json$/u.test(file.target)
        ? [(JSON.parse(String(file.body)) as { taskId: string }).taskId]
        : [],
    ),
  );
  return [...tasks].flatMap((taskId) => {
    const event = context.sqlite.firstEntityEvent(`task/${taskId}`);
    return event && isTaskBootstrapEvent(event) ? [event] : [];
  });
}

export function projectionManagedPath(path: string): boolean {
  return (
    path.startsWith("facts/") ||
    path.startsWith("decisions/decision-") ||
    path.startsWith("tasks/") ||
    path.startsWith("entities/") ||
    /\.(?:md|mdx|markdown)$/u.test(path)
  );
}

/**
 * Restores the named documents to their canonical bytes, keeping the operator's current bytes beside them as a
 * conflict copy: the path-by-path selection an operator confirmed explicitly. Retired paths are refused — the
 * canonical cut holds no document to restore there — and unknown paths likewise.
 */
export function restoreRequestedDocuments(
  context: MaterializeStoreContext,
  logicals: readonly string[],
): MaterializationReceipt {
  const currentLedger = context.ledger(),
    authoredRef = context.authoredRef(),
    parent = localGitObjectRefStore.resolveCommit(currentLedger.rootDir, authoredRef),
    parentTreePaths = context.readMaterializationDocuments
      ? listParentTreePaths(currentLedger, context.authoredRef(), parent)
      : undefined,
    { accepted, canonical } = context.sqlite.readSnapshot(() => {
      const accepted = context.cut();
      if (accepted.revision === 0)
        throw new TaskEventStoreError("invalid_store", "no accepted ledger cut exists to restore from");
      // The named selection still reads the whole closure — the same start the whole-cut pass settles from —
      // because any document in the cut may be named.
      return {
        accepted,
        canonical: new Map(
          closureFiles(context, accepted, 0, logicals, false, false, false, parentTreePaths).files.flatMap((file) =>
            "target" in file ? [[ledgerAuthoredPath(currentLedger, file.target), file] as const] : [],
          ),
        ),
      };
    }),
    restored = restoreCanonicalDocumentSelection({
      ledger: currentLedger,
      layout: context.layout(),
      headDigest: accepted.headDigest,
      canonical,
      paths: logicals,
      killpoint: context.killpoint,
      withFence: context.withFence,
    });
  const unresolved = new Set(restored.conflicts);
  for (const logical of logicals) {
    const file = canonical.get(logical);
    if (file && !unresolved.has(logical)) context.worktreeConflicts.delete(file.target);
  }
  for (const file of restored.written) context.acceptedWorktree.delete(ledgerAuthoredPath(currentLedger, file.target));
  if (restored.written.length > 0)
    alignFollowerIndex(
      {
        repoRoot: currentLedger.rootDir,
        authoredRef,
        authoredPrefix: currentLedger.authoredPrefix,
        head: parent,
        previous: null,
        visibility: restored.written,
      },
      context.withFence,
    );
  return {
    status: "visible",
    commitSha: ledgerCommitSha(context.repoId, parent),
    settlements: restored.settlements,
    conflicts: restored.conflicts,
  };
}

/** Explicit selections share the existing compare/preserve/rename settlement on every backend. */
export function restoreCanonicalDocumentSelection(input: {
  readonly ledger: LedgerGitLayout;
  readonly layout: HarnessLayout;
  readonly headDigest: string;
  readonly canonical: ReadonlyMap<string, PublicationWrite>;
  readonly paths: readonly string[];
  readonly killpoint?: (point: EventPublicationKillpoint) => void;
  readonly withFence?: WriteFence;
}) {
  const currentLedger = input.ledger,
    settlements: MaterializationSettlement[] = [],
    conflicts: string[] = [],
    written: PublicationWrite[] = [];
  for (const logical of input.paths) {
    const file = input.canonical.get(logical);
    if (!file || !("target" in file))
      throw new TaskEventStoreError("invalid_write_plan", `canonical holds no restorable document at ${logical}`);
    const target = file.target,
      settled = settledFingerprint(file),
      entry = worktreeFingerprint(localGitWorktreeSettlement.readNode(`${currentLedger.rootDir}/${target}`));
    if (entry === settled) continue;
    let copy: string | null = null;
    const restored = settleVisibleChange(
      currentLedger.rootDir,
      target,
      settled,
      new Map([[target, entry]]),
      input.killpoint,
      (hooks) => {
        const node = localGitWorktreeSettlement.readNode(`${currentLedger.rootDir}/${target}`);
        if (node && node.sha256 !== publicationDigest(file.body)) {
          hooks.beforeRename();
          copy = localGitWorktreeSettlement.preserveVisibleConflict(
            input.layout,
            `${currentLedger.rootDir}/${target}`,
            target,
            input.headDigest,
          );
        }
        localGitWorktreeSettlement.visible(currentLedger.rootDir, [file], hooks);
      },
      input.withFence,
    );
    if (!restored) {
      conflicts.push(logical);
      continue;
    }
    written.push(file);
    settlements.push({
      path: logical,
      action: entry === "missing" ? "restore" : "overwrite",
      copy: copy === null ? null : ledgerAuthoredPath(currentLedger, copy),
    });
  }
  return { written, settlements, conflicts };
}

/**
 * A machine-written file the window restates may still hold any earlier snapshot of it that an interrupted pass
 * left.
 */
export function recoverGeneratedWorktreeBaseline(
  ledger: LedgerGitLayout,
  events: readonly CanonicalEventV1[],
): ReadonlyMap<string, string> {
  const recovered = new Map<string, string>(),
    observed = new Map<string, string>();
  for (const event of events) {
    const claims = isTaskEvent(event)
      ? (event.payload.documentClaims ?? [])
      : isTaskBootstrapEvent(event)
        ? event.payload.initialDocumentClaims
        : [];
    for (const claim of claims) {
      if (claim.policyId !== TASK_PROGRESS_POLICY_ID) continue;
      const target = ledgerGitPath(ledger, claim.path),
        fingerprint = `100644:${claim.sha256}:${claim.size}`;
      if (!observed.has(target))
        observed.set(target, worktreeFingerprint(localGitWorktreeSettlement.readNode(`${ledger.rootDir}/${target}`)));
      if (observed.get(target) === fingerprint) recovered.set(target, fingerprint);
    }
  }
  return recovered;
}

export function settledFingerprint(file: PublicationWrite | PublicationDelete): string {
  return "target" in file ? `${file.mode}:${publicationDigest(file.body)}:${Buffer.byteLength(file.body)}` : "missing";
}
