import type * as OperationalStatus from "@harness-anything/kernel/internal/domain/operational-status.ts";
import { edgeConfigResidueDoctorCheck, edgeReplicaDoctor } from "./edge-replica-doctor.ts";
import { resolveLedgerGitLayout } from "@harness-anything/storage";
import path from "node:path";
import {
  DISPATCH_LIFECYCLE_PAGE_LIMIT,
  currentExecutionCuts,
  isDispatchAttemptExitedUnsettled,
  isNativeExecution,
  reviewsForExecution,
  taskWipOccupyingStatuses,
  type DispatchLifecycleView,
  type WriteReceiptDraft as WriteReceipt,
} from "@harness-anything/kernel";
import type { DaemonBuildStatus } from "./build-identity.ts";
import { scanDocCandidates } from "./doc-sync-candidate-scanner.ts";
import { readDispatchStreamHeaders, readDispatchStreamSummary } from "./dispatch-stream.ts";
import { runProcessTextAsync } from "./process-port.ts";
import { remoteDefaultBranch } from "./schedule-occurrence-workspace.ts";
import { readTaskWipSnapshot } from "./repo-cell-task-query.ts";
import { doctorLocalRootResidue } from "./repo-local-root-residue.ts";
import {
  activeReviewWorktreeBusyFromLifecycle,
  canonicalWorktreeTurnKey,
  pendingWorktreeTurnUnder,
  scanManagedReviewDirectory,
  taskClosed,
} from "./task-worktree.ts";
import { taskLineageExecutorCandidates } from "./dispatch-read.ts";
import { workspaceLinkDoctorCheck } from "./workspace-link-integrity.ts";
import type { RepoCellOperationalContext } from "./repo-cell-types.ts";
import type { RepoCellBinding, RepoTaskAction } from "./repo-cell-types.ts";

export type DoctorCheckStatus = OperationalStatus.DoctorCheckStatus;
export interface DoctorCheck {
  readonly id: string;
  readonly status: DoctorCheckStatus;
  readonly summary: string;
  readonly count: number;
  readonly next: string;
}

/**
 * `ha doctor` health: nine read-only checks over the canonical projection, local Git state and
 * the local ledger roots. Nothing here appends, scans for writes, or mutates; every check degrades
 * to `indeterminate` rather than guessing when its data source cannot answer (a missing
 * default-branch ref on an unfetched clone, a Git-less edge node, an unreachable object).
 */
export async function doctorHealth(
  cell: RepoCellOperationalContext,
  action: RepoTaskAction,
  binding: RepoCellBinding,
): Promise<WriteReceipt> {
  if (cell.mode === "remote-edge")
    return edgeReplicaDoctor(
      cell.rootDir,
      cell.input.repoId,
      undefined,
      cell.input.runtimeDaemonRoute?.userRoot,
    ) as WriteReceipt;
  const ledger = resolveLedgerGitLayout(cell.rootDir),
    gitRoots = [...new Set([cell.rootDir, ledger.rootDir])],
    tips: Record<string, BaseTip | null> = {};
  for (const root of gitRoots) tips[root] = await gitTip(root);
  const submitted = submittedRoundExecutions(cell),
    checks: DoctorCheck[] = [
      await staleDeliveredCheck(submitted, tips),
      executorUndeclaredCheck(submitted, cell),
      orphanLeaseCheck(cell),
      wipPressureCheck(cell),
      doctorLocalRootResidue(cell.rootDir),
      orphanReviewWorktreeCheck(cell),
      edgeConfigResidueDoctorCheck(cell.rootDir, cell.input.repoId, cell.input.runtimeDaemonRoute?.userRoot),
      await docDebtCheck(cell, binding),
      relationCyclesCheck(cell),
      exitedUnsettledRuntimeCheck(cell),
      workspaceLinkDoctorCheck(cell.rootDir),
      doctorBuildDrift(null),
    ],
    cut = cell.projection.readCut(),
    scope = {
      repoId: cell.input.repoId,
      productBaseRef: tips[cell.rootDir]?.ref ?? null,
      productBaseTip: tips[cell.rootDir]?.tip ?? null,
      ledgerRoot: ledger.rootDir,
      ledgerBaseRef: tips[ledger.rootDir]?.ref ?? null,
      ledgerBaseTip: tips[ledger.rootDir]?.tip ?? null,
      note: "center repository local default-branch tips only; an unfetched ref does not imply the remote is current",
    },
    payload = { schema: "doctor-health/v1" as const, scope, checks };
  const receipt = cell.readResult(
    cell.operationId(action, binding, cell.input.repoId, cut.sourceRevision),
    payload,
    cut.sourceRevision,
    null,
    cut,
  );
  return { ...receipt, ...payload } as WriteReceipt;
}

interface BaseTip {
  readonly ref: string;
  readonly tip: string;
}

/** The local tip of the repository's published default branch; null on an unfetched or local-only clone. */
async function gitTip(root: string): Promise<BaseTip | null> {
  const ref = remoteDefaultBranch(root);
  if (!ref) return null;
  const result = await git(root, ["rev-parse", ref]);
  return result.exit === 0 ? { ref, tip: result.stdout.trim() } : null;
}

async function git(root: string, args: readonly string[]): Promise<{ readonly exit: number; readonly stdout: string }> {
  try {
    return { exit: 0, stdout: await runProcessTextAsync("git", args, root) };
  } catch (error) {
    const exit = typeof error === "object" && error !== null && "status" in error ? Number(error.status) : null;
    return { exit: exit ?? -1, stdout: "" };
  }
}

function submittedRoundExecutions(cell: RepoCellOperationalContext): {
  readonly taskId: string;
  readonly status: string;
  readonly node: string;
  readonly executionId: string;
  readonly commitSha: string | null;
  readonly executor: string | null;
}[] {
  const tasks = (["submitted", "in_review", "active"] as const).flatMap(
    (status) => cell.projection.list({ status, activePackagesOnly: true, decisionRelationsOnly: true }).rows,
  );
  return tasks.flatMap((row) => {
    const task = row.snapshot.task;
    if (!task) return [];
    return currentExecutionCuts(row.snapshot)
      .filter((execution) => execution.state === "submitted")
      .map((execution) => ({
        taskId: row.taskId,
        status: task.status,
        node: task.currentNode,
        executionId: execution.executionId,
        commitSha: execution.submission?.commitSha ?? null,
        executor:
          execution.actor.executor === null ? null : `${execution.actor.executor.kind}:${execution.actor.executor.id}`,
      }));
  });
}

// Delivered cuts waiting on the review/closeout half of the chain. A cut already merged into
// the default branch is called out; one still unmerged is the normal waiting queue — either way the
// item is a warning, not a failure. Missing refs or objects make the whole check indeterminate.
async function staleDeliveredCheck(
  submitted: ReturnType<typeof submittedRoundExecutions>,
  tips: Record<string, BaseTip | null>,
): Promise<DoctorCheck> {
  const id = "stale-delivered",
    roots = Object.keys(tips);
  if (roots.every((root) => tips[root] === null))
    return {
      id,
      status: "indeterminate",
      summary: "No local default-branch ref exists; delivered-cut freshness cannot be judged.",
      count: submitted.length,
      next: "Fetch origin on the center repository, then rerun ha doctor.",
    };
  const items: string[] = [],
    measurements = new Map<string, { owner: string | null; exit: number | null }>();
  let indeterminate = false;
  for (const entry of submitted) {
    if (entry.commitSha === null) continue;
    let measured = measurements.get(entry.commitSha);
    if (!measured) {
      const owner = await gitHasCommit(roots, entry.commitSha),
        tip = owner === null ? null : tips[owner],
        exit =
          owner === null || !tip
            ? null
            : (await git(owner, ["merge-base", "--is-ancestor", entry.commitSha, tip.tip])).exit;
      measured = { owner, exit };
      measurements.set(entry.commitSha, measured);
    }
    const { owner } = measured;
    if (owner === null) {
      indeterminate = true;
      items.push(`${entry.taskId}/${entry.executionId}: commit ${entry.commitSha.slice(0, 12)} not found locally`);
      continue;
    }
    const base = tips[owner];
    if (!base) {
      indeterminate = true;
      items.push(`${entry.taskId}/${entry.executionId}: ${owner} has no default-branch ref`);
      continue;
    }
    const merged = { exit: measured.exit };
    if (merged.exit !== 0 && merged.exit !== 1) {
      indeterminate = true;
      items.push(`${entry.taskId}/${entry.executionId}: ancestry of ${entry.commitSha.slice(0, 12)} is unreadable`);
      continue;
    }
    items.push(
      `${entry.taskId}/${entry.executionId}: ${entry.commitSha.slice(0, 12)} ` +
        (merged.exit === 0 ? `already merged into ${base.ref}` : `not yet merged into ${base.ref}`),
    );
  }
  if (indeterminate)
    return {
      id,
      status: "indeterminate",
      summary: `Delivered cuts could not be fully judged: ${items.join("; ")}`,
      count: items.length,
      next: "Fetch origin and repair the local object store, then rerun ha doctor.",
    };
  return {
    id,
    status: items.length ? "warn" : "ok",
    summary: items.length
      ? `Submitted cuts awaiting closeout: ${items.join("; ")}`
      : "No submitted cuts are waiting on review or completion.",
    count: items.length,
    next: items.length
      ? "Continue each task with ha task complete; pass --consent when an approved review is ready. " +
        "Retry the same command after correcting a rejected step."
      : "Nothing to do.",
  };
}

async function gitHasCommit(roots: readonly string[], sha: string): Promise<string | null> {
  for (const root of roots) {
    const result = await git(root, ["cat-file", "-e", `${sha}^{commit}`]);
    if (result.exit === 0) return root;
  }
  return null;
}

// A submitted execution with executor=null cannot attribute the work to the runtime that did it.
// The check asks the same question completion asks: attribution is owed only while an independent
// review is still outstanding, and a reviewed cut has already had its independence judged.
function executorUndeclaredCheck(
  submitted: ReturnType<typeof submittedRoundExecutions>,
  cell: RepoCellOperationalContext,
): DoctorCheck {
  const items = submitted
    .filter((entry) => entry.node === "review" && entry.executor === null && executorAttributionOwed(cell, entry))
    .map((entry) => ({
      ...entry,
      candidates: taskLineageExecutorCandidates({
        projection: cell.projection,
        taskId: entry.taskId,
        executionId: entry.executionId,
      }).exact.map((candidate) => candidate.executorId),
    }));
  return {
    id: "executor-undeclared",
    status: items.length ? "fail" : "ok",
    summary: items.length
      ? `Submitted executions still owing executor attribution: ${items
          .map((entry) => `${entry.taskId}/${entry.executionId}`)
          .join(", ")}`
      : "No submitted execution still owes executor attribution before review.",
    count: items.length,
    next: items.length
      ? items
          .map((entry) => {
            const choices = entry.candidates.length === 0 ? ["<agent-id>"] : entry.candidates;
            return choices
              .map(
                (agent) =>
                  `Declare the executor with ha task declare-executor ${entry.taskId} ` +
                  `--execution-id ${entry.executionId} --agent ${agent} --reason <reason> before review.`,
              )
              .join(" ");
          })
          .join(" ")
      : "Nothing to do.",
  };
}

function executorAttributionOwed(
  cell: RepoCellOperationalContext,
  entry: ReturnType<typeof submittedRoundExecutions>[number],
): boolean {
  const snapshot = cell.projection.read(entry.taskId).snapshot,
    task = snapshot.task,
    execution = snapshot.executions.find(
      (candidate) => isNativeExecution(candidate) && candidate.executionId === entry.executionId,
    );
  return (
    task?.status === "in_review" &&
    task.currentNode === "review" &&
    execution !== undefined &&
    isNativeExecution(execution) &&
    execution.state === "submitted" &&
    execution.actor.executor === null &&
    execution.submission?.completionContract?.closeoutGates?.review !== false &&
    reviewsForExecution(snapshot.reviews, execution).length === 0
  );
}

// An orphaned lease is a held lease past its TTL: the holder may still be alive, so this only
// reports the record, never a verdict on the worker.
function orphanLeaseCheck(cell: RepoCellOperationalContext): DoctorCheck {
  const now = cell.now(),
    items = (["planned", ...taskWipOccupyingStatuses] as const)
      .flatMap((status) => cell.projection.list({ status, activePackagesOnly: true, decisionRelationsOnly: true }).rows)
      .flatMap((row) => {
        const lease = cell.projection.currentLease(row.taskId, now);
        return lease !== null && lease.phase === "orphaned"
          ? [`${row.taskId}/${lease.executionId} (expired ${lease.expiresAt})`]
          : [];
      });
  return {
    id: "orphan-lease",
    status: items.length ? "warn" : "ok",
    summary: items.length ? `Leases past expiry: ${items.join(", ")}` : "No held or orphaned lease is past its expiry.",
    count: items.length,
    next: items.length
      ? "A peer may rejoin with ha task start <task-id>; the reservation CAS fences the takeover."
      : "Nothing to do.",
  };
}

// Detached reviewer snapshots live under `.worktrees/.review/<taskId>/<commit>` only while a
// review dispatch is running. Any inactive checkout or empty task bucket left behind is reported
// read-only without mutating the repository.
function orphanReviewWorktreeCheck(cell: RepoCellOperationalContext): DoctorCheck {
  const id = "orphan-review-worktree",
    scan = scanManagedReviewDirectory(cell.rootDir);
  if (scan.entries.length === 0 && scan.emptyTaskDirectories.length === 0)
    return {
      id,
      status: "ok",
      summary: "No orphaned .worktrees/.review checkouts remain on disk.",
      count: 0,
      next: "Nothing to do.",
    };
  const activeViews: DispatchLifecycleView[] = [];
  if (scan.entries.length > 0) {
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    try {
      for (let page = 0; page < 20; page += 1) {
        const lifecycle = cell.projection.readDispatchLifecycle({
          by: "active",
          limit: DISPATCH_LIFECYCLE_PAGE_LIMIT,
          ...(cursor ? { cursor } : {}),
        });
        if (lifecycle.status !== "ready")
          return {
            id,
            status: "indeterminate",
            summary: `Orphaned .worktrees/.review checkouts could not be judged at watermark ${String(lifecycle.watermark)} of source ${String(lifecycle.sourceRevision)}; the projection cut is pending.`,
            count: 0,
            next: "Run ha daemon projection rebuild, then rerun ha doctor.",
          };
        activeViews.push(...lifecycle.rows);
        if (!lifecycle.nextCursor || seenCursors.has(lifecycle.nextCursor)) break;
        seenCursors.add(lifecycle.nextCursor);
        cursor = lifecycle.nextCursor;
      }
    } catch (error) {
      return {
        id,
        status: "indeterminate",
        summary: `Orphaned .worktrees/.review checkouts could not be judged: ${error instanceof Error ? error.message : String(error)}`,
        count: 0,
        next: "Run ha daemon projection rebuild, then rerun ha doctor.",
      };
    }
  }
  const busyByLifecycle = activeReviewWorktreeBusyFromLifecycle(activeViews, scan.entries),
    items: string[] = [];
  for (const entry of scan.entries) {
    const key = canonicalWorktreeTurnKey(entry.targetPath);
    if (busyByLifecycle.has(key) || pendingWorktreeTurnUnder(entry.targetPath)) continue;
    const rel = path.relative(cell.rootDir, entry.targetPath).split(path.sep).join("/"),
      task = cell.projection.read(entry.taskId).snapshot.task,
      disposition = task?.packageDisposition,
      tag = !task
        ? "missing task"
        : taskClosed(task)
          ? disposition && disposition !== "active"
            ? disposition
            : task.status
          : `idle ${task.status}`;
    items.push(`${rel} (${tag})`);
  }
  for (const emptyDir of scan.emptyTaskDirectories) {
    if (pendingWorktreeTurnUnder(emptyDir)) continue;
    const rel = path.relative(cell.rootDir, emptyDir).split(path.sep).join("/");
    items.push(`${rel}/ (empty)`);
  }
  const shown = items.slice(0, 8),
    more = items.length > shown.length ? ` (+${String(items.length - shown.length)} more)` : "";
  return {
    id,
    status: items.length ? "warn" : "ok",
    summary: items.length
      ? `Orphaned .worktrees/.review residue: ${shown.join(", ")}${more}`
      : "No orphaned .worktrees/.review checkouts remain on disk.",
    count: items.length,
    next: items.length
      ? "Restart the daemon (ha daemon stop && ha daemon start --service) to reconcile closed-task review worktrees, or remove orphaned checkouts with git worktree remove --force <path> && git worktree prune, then rerun ha doctor."
      : "Nothing to do.",
  };
}

function wipPressureCheck(cell: RepoCellOperationalContext): DoctorCheck {
  const snapshot = readTaskWipSnapshot(cell),
    ratio = snapshot.limit === 0 ? 0 : snapshot.counted.length / snapshot.limit;
  return {
    id: "wip-pressure",
    status: snapshot.counted.length >= snapshot.limit ? "fail" : ratio >= 0.8 ? "warn" : "ok",
    summary: `Execution WIP is ${snapshot.counted.length}/${snapshot.limit} (${snapshot.limitLabel}).`,
    count: snapshot.counted.length,
    next:
      ratio >= 0.8
        ? "Settle or block WIP tasks before admitting more executions; see ha task list --status in_review."
        : "Nothing to do.",
  };
}

// Caller-visible doc debt only: what this caller's own sync enumeration would submit. It is
// not a fleet-wide statement — another caller's dirty worktree is invisible here.
async function docDebtCheck(cell: RepoCellOperationalContext, binding: RepoCellBinding): Promise<DoctorCheck> {
  try {
    const scan = scanDocCandidates({
        rootDir: cell.rootDir,
        workspaceId: cell.input.repoId,
        store: cell.store,
        projection: cell.projection,
        actor: binding.actor,
        source: binding.source,
        now: cell.now(),
        nodeTaskMaterializationPolicy: cell.input.nodeTaskMaterializationPolicy,
      }),
      eligible = scan.rows.filter((row) => row.state === "eligible");
    return {
      id: "doc-debt",
      status: eligible.length ? "warn" : "ok",
      summary: eligible.length
        ? `Caller-visible eligible but unsubmitted documents: ${eligible
            .map((row) => row.path)
            .join(", ")} (caller-visible scope, not fleet-wide)`
        : "No caller-visible eligible documents are waiting to be submitted.",
      count: eligible.length,
      next: eligible.length
        ? "Run ha doc sync --submit --task <task-id>, or ha task complete <task-id> for task-bound closeout documents."
        : "Nothing to do.",
    };
  } catch (error) {
    return {
      id: "doc-debt",
      status: "indeterminate",
      summary: `Document debt could not be scanned: ${error instanceof Error ? error.message : String(error)}`,
      count: 0,
      next: "Repair the repository working tree or run ha daemon projection rebuild, then rerun ha doctor.",
    };
  }
}

// A typed relation cycle is a canonical-data defect that no automatic repair may rewrite. The
// check reports every witness and leaves retirement to the authorized operator.
function relationCyclesCheck(cell: RepoCellOperationalContext): DoctorCheck {
  let audit: ReturnType<RepoCellOperationalContext["projection"]["readRelationCycleAudit"]>;
  try {
    audit = cell.projection.readRelationCycleAudit();
  } catch (error) {
    return {
      id: "relation-cycles",
      status: "indeterminate",
      summary: `Typed relation cycles could not be audited: ${error instanceof Error ? error.message : String(error)}`,
      count: 0,
      next: "Repair the repository working tree or run ha daemon projection rebuild, then rerun ha doctor.",
    };
  }
  if (audit.status !== "ready")
    return {
      id: "relation-cycles",
      status: "indeterminate",
      summary: `Typed relation cycles could not be judged at watermark ${String(audit.watermark)} of source ${String(audit.sourceRevision)}; the projection cut is pending.`,
      count: 0,
      next: "Run ha daemon projection rebuild, then rerun ha doctor.",
    };
  return {
    id: "relation-cycles",
    status: audit.issues.length ? "fail" : "ok",
    summary: audit.issues.length
      ? `Active typed relation cycles: ${audit.issues
          .map(
            (issue) =>
              `${issue.relationType} ${issue.nodeRefs.join(" -> ")} (relations: ${issue.relationIds.join(", ")})`,
          )
          .join("; ")}`
      : `No active typed relation cycles across ${String(audit.scannedEdges)} relation edges.`,
    count: audit.issues.length,
    next: audit.issues.length
      ? "Retire one edge of each cycle through the normal Relation retire write after deciding which semantic edge is wrong; the audit never edits the ledger."
      : "Nothing to do.",
  };
}

function streamRecordedExit(summary: ReturnType<typeof readDispatchStreamSummary>): boolean {
  return Boolean(summary?.terminalOutcome != null || summary?.records.some((record) => record.kind === "process_exit"));
}

// Exited-but-unsettled runtimes leave task/review gates stalled while the underlying process
// already exited. Read-only check combining projection lifecycle state and local dispatch streams.
function exitedUnsettledRuntimeCheck(cell: RepoCellOperationalContext): DoctorCheck {
  const exited = new Map<string, string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let scanned = 0;
  try {
    for (let page = 0; page < 20; page += 1) {
      const lifecycle = cell.projection.readDispatchLifecycle({
        by: "active",
        limit: DISPATCH_LIFECYCLE_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      });
      if (lifecycle.status !== "ready")
        return {
          id: "exited-unsettled-runtime",
          status: "indeterminate",
          summary: `Exited-but-unsettled runtimes could not be judged at watermark ${String(lifecycle.watermark)} of source ${String(lifecycle.sourceRevision)}; the projection cut is pending.`,
          count: 0,
          next: "Run ha daemon projection rebuild, then rerun ha doctor.",
        };
      for (const row of lifecycle.rows) {
        scanned += 1;
        if (row.attempt.outcome !== null) continue;
        const summary = readDispatchStreamSummary(cell.rootDir, row.attempt.dispatchId);
        if (isDispatchAttemptExitedUnsettled(row) || streamRecordedExit(summary))
          exited.set(row.attempt.runtimeSessionId, row.attempt.dispatchId);
      }
      if (!lifecycle.nextCursor || seenCursors.has(lifecycle.nextCursor)) break;
      seenCursors.add(lifecycle.nextCursor);
      cursor = lifecycle.nextCursor;
    }
    for (const header of readDispatchStreamHeaders(cell.rootDir)) {
      if (exited.has(header.runtimeSessionId)) continue;
      const summary = readDispatchStreamSummary(cell.rootDir, header.dispatchId);
      if (!streamRecordedExit(summary)) continue;
      const lifecycle = cell.projection.readDispatchLifecycle({ by: "dispatch", dispatchIds: [header.dispatchId] });
      if (lifecycle.status !== "ready")
        return {
          id: "exited-unsettled-runtime",
          status: "indeterminate",
          summary: `Exited-but-unsettled runtimes could not be judged at watermark ${String(lifecycle.watermark)} of source ${String(lifecycle.sourceRevision)}; the projection cut is pending.`,
          count: 0,
          next: "Run ha daemon projection rebuild, then rerun ha doctor.",
        };
      const row = lifecycle.rows[0];
      if (!row || row.attempt.outcome === null) exited.set(header.runtimeSessionId, header.dispatchId);
    }
  } catch (error) {
    return {
      id: "exited-unsettled-runtime",
      status: "indeterminate",
      summary: `Exited-but-unsettled runtimes could not be audited: ${error instanceof Error ? error.message : String(error)}`,
      count: 0,
      next: "Run ha daemon projection rebuild, then rerun ha doctor.",
    };
  }
  const items = [...exited.entries()].map(([runtimeSessionId, dispatchId]) => `${runtimeSessionId} (${dispatchId})`);
  return {
    id: "exited-unsettled-runtime",
    status: items.length ? "warn" : "ok",
    summary: items.length
      ? `Exited runtimes awaiting terminal settlement: ${items.join("; ")}`
      : `No exited runtimes await terminal settlement across ${String(scanned)} active dispatches.`,
    count: items.length,
    next: items.length
      ? "Run ha runtime cancel <runtime-session-id> (or ha daemon fleet edge sync on an edge node, or ha runtime cancel <id> --ruling <reason> on the center for an unreachable node)."
      : "Nothing to do.",
  };
}

// Host composition supplies the observed process build pair in the same health response.
export function doctorBuildDrift(build: Pick<DaemonBuildStatus, "loadedBuildId" | "diskBuildId"> | null): DoctorCheck {
  const loaded = build?.loadedBuildId,
    disk = build?.diskBuildId;
  return !loaded || !disk
    ? {
        id: "build-drift",
        status: "indeterminate",
        count: 0,
        summary: "The loaded/disk build identities are unavailable; center build drift cannot be judged.",
        next: "Run ha daemon status on the center to inspect its build identities.",
      }
    : {
        id: "build-drift",
        status: loaded === disk ? "ok" : "warn",
        count: loaded === disk ? 0 : 1,
        summary:
          loaded === disk
            ? `Daemon build ${loaded} matches disk.`
            : `Daemon loaded build ${loaded} while disk has ${disk}.`,
        next:
          loaded === disk
            ? "Nothing to do."
            : "Let the center daemon drain, or restart it with ha daemon start --service.",
      };
}

export function fleetVersionDoctorCheck(warnings: readonly string[]): DoctorCheck {
  const incompatible = [
    ...new Set(warnings.filter((warning) => /(?:edge_upgrade_required|protocol_version_unsupported)/u.test(warning))),
  ];
  return incompatible.length === 0
    ? {
        id: "fleet-version",
        status: "ok",
        count: 0,
        summary: "Fleet peers are protocol-compatible despite build differences.",
        next: "Nothing to do.",
      }
    : {
        id: "fleet-version",
        status: "warn",
        count: incompatible.length,
        summary: incompatible.join(" | "),
        next: "Run ha edge upgrade on the edge node (and update the center if behind), then reconnect the Fleet session.",
      };
}
