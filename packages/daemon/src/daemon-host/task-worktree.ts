import type { RepoCellOperationalContext } from "./repo-cell-types.ts";
import type { DispatchLifecycleReader } from "./runtime-dispatch-admission.ts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  DISPATCH_LIFECYCLE_PAGE_LIMIT,
  consumeKnownError,
  resolveHarnessLayout,
  type DispatchLifecycleView,
  type TaskProjection,
  type TaskV2,
  type TaskWorktreeBindingV1,
  type WriteReceiptDraft as WriteReceipt,
} from "@harness-anything/kernel";
import {
  presetSnapshotReader as readPresetSnapshotReader,
  taskClosed as taskClosedFromProjection,
  taskOutputShape as readTaskOutputShape,
  taskWorktreeBinding as readTaskWorktreeBinding,
  taskWorkspaceView as readTaskWorkspaceView,
} from "@harness-anything/application/internal/queries/task-workspace-read.ts";
import { cellCodedError } from "./repo-cell-errors.ts";
import { resolveContainedPath } from "./contained-path.ts";
import { runProcessExitAsync, runProcessTextAsync } from "./process-port.ts";
import { timeDispatchStage } from "./dispatch-stage-clock.ts";
import type { TaskWorkspaceView } from "./protocol/daemon-protocol-results.ts";
import {
  abortInterruptedWorktreeOperation,
  addManagedWorktree,
  advanceIdleCheckout,
  continuePublishedBranch,
  publishedBranchRef,
  reclaimDetail,
  reclaimManagedWorktree,
  retainedForItsWork,
  stillKeptWorktree,
  remoteDefaultBranch,
  repositoryBaseRef,
  hasGitWorkTree,
  hasUnbornHead,
  type ManagedWorktree,
  type WorktreeReclaim,
} from "./schedule-occurrence-workspace.ts";
import {
  cleanupWorktreeSetup,
  isLinkedWorktree,
  removeEmptyWorktreeDirectory,
  removeMirrorEntry,
  runWorktreeSetup,
  unlinkWorktreeLedger,
  worktreeAuthoredRelative,
  worktreeSetupFailure,
  type WorktreeSetupResult,
  type WorktreeSetupSettings,
} from "./worktree-setup.ts";
import { removeWorktreeAfterNodeModulesCleanup } from "./worktree-node-modules-cleanup.ts";

// dec_BBA713052997C3EF5F5D3DD952: a task's worktree binding follows from fields fixed at its creation; the node
// that runs the task checks it out on first start or dispatch and reclaims it when the task closes. There is no
// worktree command. dec_8B3FCCD256CAC5B0BF3CCEDE58: it is cut from the repository's own default branch and
// prepared by the steps Settings `worktree.setup` declares.

const managedByHarness = "Harness manages this worktree; no command is needed.";

/** Reads a preset snapshot by digest: the task's profile output shape is one input of its binding. */
export type PresetSnapshotRead = (digest: string) => unknown;

/** One reader per request: tasks compiled from the same preset share one snapshot read. */
export function presetSnapshotReader(projection: Pick<TaskProjection, "readPresetSnapshot">): PresetSnapshotRead {
  return readPresetSnapshotReader(projection);
}

/** The task's declared output shape: the compiled preset snapshot's profile field, or null before it compiles. */
export function taskOutputShape(
  task: { readonly presetSnapshotDigest?: string | null } | null | undefined,
  readPresetSnapshot: PresetSnapshotRead,
): string | null {
  return readTaskOutputShape(task, readPresetSnapshot);
}

/** The binding is derived, never stored (dec_01KY4Y2MW94HM5QK5Q1208XJZ5): id, class and output shape. */
export function taskWorktreeBinding(
  task: TaskV2 | null | undefined,
  readPresetSnapshot: PresetSnapshotRead,
): TaskWorktreeBindingV1 | null {
  return readTaskWorktreeBinding(task, readPresetSnapshot);
}

/** What a node checks out for a task: its binding while the task is open, nothing once it is closed. */
export function openTaskWorktreeBinding(
  task: TaskV2 | null | undefined,
  readPresetSnapshot: PresetSnapshotRead,
): TaskWorktreeBindingV1 | null {
  return task && !taskClosed(task) ? taskWorktreeBinding(task, readPresetSnapshot) : null;
}

/**
 * dec_8B3FCCD256CAC5B0BF3CCEDE58 CH4: every task has one place it works in — its worktree when it changes
 * repository files, otherwise its own task package directory.
 */
export function taskWorkspaceView(
  rootDir: string,
  task: TaskV2 | null | undefined,
  packagePath: string | null,
  readPresetSnapshot: PresetSnapshotRead,
  /** The authored root, resolved once by the caller; null where only a worktree is shown (the agenda reads no files). */
  authoredRoot: string | null,
): TaskWorkspaceView | null {
  return readTaskWorkspaceView(rootDir, task, packagePath, readPresetSnapshot, authoredRoot, isLinkedWorktree);
}

type WorktreeBaseUnavailableReason = "unborn" | "detached" | "no_resolvable_default_base";

/** The one named failure for a binding that cannot be cut from a Git repository. */
export function worktreeBaseUnavailableError(
  rootDir: string,
  taskId: string,
  binding: TaskWorktreeBindingV1,
  reason: WorktreeBaseUnavailableReason,
  detail?: string,
): Error {
  return Object.assign(
    cellCodedError(
      "worktree_base_unavailable",
      `Task ${taskId}'s worktree ${binding.path} cannot be created (reason: ${reason}): ${rootDir} has no ` +
        "resolvable default base commit to cut it from. Create the repository's first commit or configure a " +
        "reachable default branch, then dispatch the task again." +
        (detail ? ` ${detail}` : ""),
    ),
    { reason },
  );
}

export interface TaskWorktreeCheckout {
  readonly cwd: string;
  readonly branch: string;
  /**
   * What a new checkout was cut from: the task branch another node pushed, else the default branch; null when
   * the worktree was already here.
   */
  readonly baseRef: string | null;
  readonly setup: WorktreeSetupResult;
}

/**
 * Checks a binding out on this node, or finds it already there, then runs the Settings setup steps that have not
 * succeeded in it yet. The binding is all it takes: this node derives it from its projection, an edge receives it
 * from the center (dec_57370FF2021DADF04E3B21724D CH2). A checkout continues the delivery branch it holds — a new
 * one starts from the copy another node pushed before the default branch (CH3); with no pushed copy, an existing
 * one that never worked is advanced to the present default branch instead, so a checkout a refused or cancelled
 * dispatch left behind never pins its retry to a stale baseline. A Git-less edge has no worktree to give: null,
 * not a failure (dec_BBA713052997C3EF5F5D3DD952 CH3). A Git repository with no resolvable default base is
 * refused here before a caller can select the repository root as a fallback (issue #4431).
 * A start is not a provider launch and keeps recording the no-workspace answer.
 * An accepted handoff commit instead requires that exact, retrievable SHA and a clean checkout before and after
 * setup. An existing checkout at another commit is preserved and refused.
 */
export interface TaskWorktreeCheckoutOptions {
  readonly readDispatchLifecycle?: DispatchLifecycleReader;
  /**
   * The exact commit a reviewer must inspect. The checkout is created at this commit when absent, and an existing
   * checkout at any other commit is refused instead of being advanced: a review must never run on bytes other than
   * the frozen delivery it will register a verdict against. Absent for every non-reviewer caller.
   */
  readonly pinnedCommit?: string | null;
  /**
   * A reviewer whose cut has no code delivery has no commit to pin. It still reviews in the task worktree, but does
   * not sample or advance the published branch: the artifact submission is the subject, not the checkout tip.
   */
  readonly followPublishedBranch?: boolean;
  /**
   * The caller already fetched the default branch for this request, so a fresh checkout cuts from it without
   * fetching it again. A remote edge does so in its workspace preflight, which also verifies it against the center.
   */
  readonly defaultBranchFetched?: boolean;
  /**
   * Timeout budget in milliseconds for detached review worktree materialization (`git worktree add --detach`)
   * and cleanup (`git worktree remove --force`). Defaults to `DEFAULT_REVIEW_WORKTREE_CHECKOUT_TIMEOUT_MS`.
   */
  readonly reviewCheckoutTimeoutMs?: number;
}

export async function checkoutTaskWorktree(
  rootDir: string,
  taskId: string,
  binding: TaskWorktreeBindingV1,
  worktree: WorktreeSetupSettings,
  acceptedCommit?: string,
  stackedCommit?: string,
  options: TaskWorktreeCheckoutOptions = {},
): Promise<TaskWorktreeCheckout | null> {
  const cwd = path.join(rootDir, binding.path),
    steps = worktree.setup,
    stepTimeoutMs = worktree.setupStepTimeoutMs;
  if (options.pinnedCommit !== undefined) {
    const pinnedCommit = options.pinnedCommit;
    if (pinnedCommit === null || !/^[0-9a-f]{40}$/u.test(pinnedCommit))
      throw cellCodedError(
        "review_checkout_commit_unavailable",
        `Task ${taskId}'s reviewer dispatch has no frozen delivery commit to check out.`,
      );
    // A review is a read of an immutable cut, not another use of the worker's mutable
    // delivery checkout. Keep the two worktrees independent — and serialize checkout and
    // reclaim on the review path itself so a settling review cannot remove the snapshot
    // while a successor review is preparing or verifying it.
    const reviewCwd = pinnedReviewWorktreePath(rootDir, taskId, pinnedCommit),
      turnKey = canonicalWorktreeTurnKey(reviewCwd),
      checkoutTimeoutMs = options.reviewCheckoutTimeoutMs ?? DEFAULT_REVIEW_WORKTREE_CHECKOUT_TIMEOUT_MS;
    bumpReviewWorktreeGeneration(turnKey);
    return inWorktreeTurn(reviewCwd, async () => {
      bumpReviewWorktreeGeneration(turnKey);
      await ensurePinnedCommit(rootDir, binding.branch, pinnedCommit);
      let fresh = lstatSync(reviewCwd, { throwIfNoEntry: false }) === undefined;
      if (!fresh && (await pinnedReviewWorktreeDefect(rootDir, reviewCwd, pinnedCommit)) !== null) {
        await removeManagedReviewWorktreeDirectory(rootDir, reviewCwd, checkoutTimeoutMs);
        fresh = true;
      }
      if (fresh) {
        try {
          await addPinnedReviewWorktree(rootDir, reviewCwd, pinnedCommit, checkoutTimeoutMs);
        } catch (error) {
          await cleanupInterruptedPinnedReviewWorktree(rootDir, reviewCwd, checkoutTimeoutMs).catch(consumeKnownError);
          throw error;
        }
      }
      const verify = () => verifyReviewCheckout(reviewCwd, pinnedCommit);
      await verify();
      const prepared = await runWorktreeSetup({
        rootDir,
        cwd: reviewCwd,
        taskId,
        steps,
        stepTimeoutMs,
        fresh,
        refreshTaskPackage: false,
      });
      await verify();
      return {
        cwd: reviewCwd,
        branch: binding.branch,
        baseRef: fresh ? pinnedCommit : null,
        setup: prepared,
      };
    });
  }
  return inWorktreeTurn(cwd, async () => {
    if (acceptedCommit !== undefined) {
      if (!/^[0-9a-f]{40}$/u.test(acceptedCommit))
        throw cellCodedError("runtime_handoff_sha_invalid", "Handoff requires a complete commit SHA.");
      const git = (directory: string, ...args: string[]) =>
        runProcessTextAsync(
          "git",
          ["-C", directory, ...args],
          undefined,
          { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          undefined,
          undefined,
          { timeoutMs: 30_000 },
        );
      // Fetch the immutable anchor, never a newer tip of the task branch.
      await git(rootDir, "fetch", "--quiet", "origin", acceptedCommit);
      const fresh = !existsSync(cwd);
      if (fresh) await addManagedWorktree(rootDir, { cwd, branch: binding.branch, baseRef: acceptedCommit });
      const verify = () => verifyHandoffWorktree(cwd, acceptedCommit);
      await verify();
      const prepared = await runWorktreeSetup({ rootDir, cwd, taskId, steps, stepTimeoutMs, fresh });
      await verify();
      return { cwd, branch: binding.branch, baseRef: fresh ? acceptedCommit : null, setup: prepared };
    }
    if (stackedCommit !== undefined) {
      if (!/^[0-9a-f]{40}$/u.test(stackedCommit))
        throw cellCodedError("invalid_proof", "Stack anchor requires a complete commit SHA.");
      const fresh = !existsSync(cwd);
      if (fresh) await addManagedWorktree(rootDir, { cwd, branch: binding.branch, baseRef: stackedCommit });
      const verify = async () => {
        const branch = await runProcessTextAsync("git", ["-C", cwd, "branch", "--show-current"]);
        if (branch.trim() !== binding.branch)
          throw cellCodedError("invalid_proof", "Stack checkout must use the task branch.");
        await runProcessTextAsync("git", ["-C", cwd, "merge-base", "--is-ancestor", stackedCommit, "HEAD"]);
      };
      await verify();
      const prepared = await runWorktreeSetup({ rootDir, cwd, taskId, steps, stepTimeoutMs, fresh });
      await verify();
      return { cwd, branch: binding.branch, baseRef: fresh ? stackedCommit : null, setup: prepared };
    }
    const fresh = !existsSync(cwd);
    if (fresh && !options.defaultBranchFetched)
      await timeDispatchStage("origin_refresh", () => refreshDefaultBranch(rootDir));
    let defaultRef: string | null;
    try {
      defaultRef = repositoryBaseRef(rootDir);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith("Configured delivery.targetRef")) throw error;
      if (!hasGitWorkTree(rootDir)) throw error;
      throw worktreeBaseUnavailableError(rootDir, taskId, binding, "no_resolvable_default_base", error.message);
    }
    if (fresh && !defaultRef) {
      if (!hasGitWorkTree(rootDir)) return null;
      const reason = hasUnbornHead(rootDir)
        ? "unborn"
        : (await runProcessExitAsync("git", ["-C", rootDir, "symbolic-ref", "--quiet", "--short", "HEAD"])).exitCode ===
            0
          ? "no_resolvable_default_base"
          : "detached";
      throw worktreeBaseUnavailableError(rootDir, taskId, binding, reason);
    }
    // A runtime that stopped mid-rebase or mid-merge leaves conflict residue; clear it before judging the branch.
    if (!fresh)
      await abortInterruptedWorktreeOperation(
        rootDir,
        cwd,
        options.readDispatchLifecycle ??
          (() => {
            throw cellCodedError(
              "dispatch_lifecycle_pending",
              "Workspace ownership requires a canonical lifecycle read.",
            );
          }),
      );
    // The delivery branch is the one the checkout holds; the task id only names the branch a fresh checkout is cut
    // as. A worker may move a task to another delivery branch, and judging it against origin/<task id> then measures
    // the abandoned branch.
    const branch = fresh ? binding.branch : ((await heldBranch(cwd)) ?? binding.branch),
      followPublished = options.followPublishedBranch !== false,
      // An artifact-only reviewer has no frozen code commit; it must not turn a publication state into its subject.
      published =
        followPublished || fresh
          ? await timeDispatchStage("published_branch_fetch", () => publishedBranchRef(rootDir, branch))
          : null;
    if (fresh)
      await timeDispatchStage("worktree_add", () =>
        addManagedWorktree(rootDir, { cwd, branch, baseRef: published ?? defaultRef! }),
      );
    if (followPublished) {
      // A checkout this node already had, or a branch that survived one, may predate another node's push.
      if (published) await continuePublishedBranch(cwd, published);
      // With no published task branch to continue, a checkout a refused or cancelled dispatch cut may also predate
      // the default branch itself: one that never worked is advanced, so the retry starts on the present baseline.
      else if (defaultRef) await advanceIdleCheckout(cwd, defaultRef);
    }
    return {
      cwd,
      branch,
      baseRef: fresh ? (published ?? defaultRef) : null,
      // Artifact-only reviews reuse the implementation checkout but must leave its package and bases intact.
      setup: await timeDispatchStage("worktree_setup", () =>
        runWorktreeSetup({
          rootDir,
          cwd,
          taskId,
          steps,
          stepTimeoutMs,
          fresh,
          refreshTaskPackage: followPublished,
        }),
      ),
    };
  });
}

/**
 * The branch a checkout delivers on; null on a detached HEAD, where the binding's branch still names the delivery.
 * A worker may switch a task to another delivery branch (a slice under a new name), so the checkout is the only
 * place that records which branch is now the task's.
 */
async function heldBranch(cwd: string): Promise<string | null> {
  const branch = (await runProcessTextAsync("git", ["-C", cwd, "branch", "--show-current"])).trim();
  return branch || null;
}

/** A reviewer's cut must be readable here: its own commit, the published task branch, or nothing to review. */
async function ensurePinnedCommit(rootDir: string, branch: string, commit: string): Promise<void> {
  const hasCommit = async () =>
    (
      await runProcessExitAsync(
        "git",
        ["-C", rootDir, "cat-file", "-e", `${commit}^{commit}`],
        undefined,
        undefined,
        undefined,
        undefined,
        { timeoutMs: 30_000 },
      )
    ).exitCode === 0;
  if (await hasCommit()) return;
  // The cut may already be published on the task branch, including when this node never fetched it.
  for (const ref of [commit, `+refs/heads/${branch}:refs/remotes/origin/${branch}`])
    await runProcessExitAsync(
      "git",
      ["-C", rootDir, "fetch", "--quiet", "origin", ref],
      undefined,
      { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      undefined,
      undefined,
      { timeoutMs: 30_000 },
    ).then(
      () => undefined,
      () => undefined,
    );
  if (await hasCommit()) return;
  throw cellCodedError(
    "review_checkout_commit_unavailable",
    `The frozen delivery commit ${commit} is not available in ${rootDir}. Push the frozen cut or dispatch the review ` +
      "on a node that holds it; a reviewer must not inspect another commit.",
  );
}

export async function fetchPinnedReviewCommitFromOrigin(rootDir: string, commit: string): Promise<void> {
  if (!/^[0-9a-f]{40}$/u.test(commit))
    throw cellCodedError("review_checkout_commit_unavailable", "The frozen delivery commit is not a full Git SHA.");
  try {
    await reviewGit(
      rootDir,
      "fetch",
      "--refetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      "--quiet",
      "origin",
      commit,
    );
    await reviewGit(rootDir, "cat-file", "-e", `${commit}^{commit}`);
  } catch {
    throw cellCodedError(
      "review_checkout_commit_unavailable",
      `The frozen delivery commit ${commit} is not reachable from origin; a reviewer must not inspect another commit.`,
    );
  }
}

export const DEFAULT_REVIEW_WORKTREE_CHECKOUT_TIMEOUT_MS = 180_000;

/** The reviewer's immutable checkout is separate from the task's mutable delivery worktree. */
function pinnedReviewWorktreePath(rootDir: string, taskId: string, commit: string): string {
  return path.join(rootDir, ".worktrees", ".review", taskId, commit);
}

function containedReviewLeafTurnKey(rootDir: string, cwd: string): string | null {
  const reviewRoot = path.join(rootDir, ".worktrees", ".review"),
    base = path.basename(cwd),
    taskDir = path.dirname(cwd),
    taskName = path.basename(taskDir);
  if (
    !base ||
    base === "." ||
    base === ".." ||
    !taskName ||
    taskName === "." ||
    taskName === ".." ||
    path.dirname(taskDir) !== reviewRoot
  )
    return null;
  if (existsSync(reviewRoot)) {
    const resolvedReviewRoot = resolveContainedPath(reviewRoot, ".");
    if (resolvedReviewRoot === null) return null;
    if (existsSync(taskDir)) {
      const resolvedTaskDir = resolveContainedPath(reviewRoot, path.relative(reviewRoot, taskDir));
      if (resolvedTaskDir === null || path.dirname(resolvedTaskDir) !== resolvedReviewRoot) return null;
    }
  }
  return canonicalWorktreeTurnKey(cwd);
}

interface RegisteredReviewWorktreeStanza {
  readonly worktreePath: string;
  readonly locked: boolean;
}

async function registeredReviewWorktreeStanzas(
  rootDir: string,
  targetTurnKey: string,
): Promise<readonly RegisteredReviewWorktreeStanza[]> {
  const raw = await reviewGit(rootDir, "worktree", "list", "--porcelain", "-z"),
    matched: RegisteredReviewWorktreeStanza[] = [];
  for (const stanza of raw.split("\0\0")) {
    const records = stanza.split("\0").filter(Boolean),
      first = records[0];
    if (!first?.startsWith("worktree ")) continue;
    const worktreePath = first.slice("worktree ".length);
    if (canonicalWorktreeTurnKey(worktreePath) !== targetTurnKey) continue;
    matched.push({
      worktreePath,
      locked: records.some((record) => record === "locked" || record.startsWith("locked ")),
    });
  }
  return matched;
}

async function unlockTargetReviewWorktree(rootDir: string, cwd: string): Promise<boolean> {
  const targetTurnKey = containedReviewLeafTurnKey(rootDir, cwd);
  if (targetTurnKey === null) return false;
  const matched = await registeredReviewWorktreeStanzas(rootDir, targetTurnKey);
  for (const entry of matched) {
    if (entry.locked) await reviewGit(rootDir, "worktree", "unlock", entry.worktreePath);
  }
  return matched.length > 0;
}

async function pruneStaleReviewWorktreeRegistration(rootDir: string, cwd: string): Promise<void> {
  if (lstatSync(cwd, { throwIfNoEntry: false }) !== undefined) return;
  if (await unlockTargetReviewWorktree(rootDir, cwd)) {
    await reviewGit(rootDir, "worktree", "prune", "--expire=now");
  }
}

async function addPinnedReviewWorktree(
  rootDir: string,
  cwd: string,
  commit: string,
  timeoutMs = DEFAULT_REVIEW_WORKTREE_CHECKOUT_TIMEOUT_MS,
): Promise<void> {
  /* @gate-identity non-state/environment-io.1933a00ec3702ddb */ mkdirSync(path.dirname(cwd), { recursive: true });
  await pruneStaleReviewWorktreeRegistration(rootDir, cwd);
  await reviewWorktreeGit(rootDir, timeoutMs, "worktree", "add", "--detach", cwd, commit);
}

function reviewWorktreeGit(rootDir: string, timeoutMs: number, ...args: string[]): Promise<string> {
  return runProcessTextAsync(
    "git",
    ["-C", rootDir, "-c", "core.longpaths=true", ...args],
    undefined,
    { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    undefined,
    undefined,
    { timeoutMs },
  ).then((output) => output.trim());
}

function reviewGit(rootDir: string, ...args: string[]): Promise<string> {
  return runProcessTextAsync(
    "git",
    ["-C", rootDir, "-c", "core.longpaths=true", ...args],
    undefined,
    { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    undefined,
    undefined,
    { timeoutMs: 30_000 },
  ).then((output) => output.trim());
}

/** The reviewer's checkout is the frozen cut or it is not prepared: never advance, reset, or silently accept another HEAD. */
function reviewCheckoutHeadMismatch(
  cwd: string,
  commit: string,
  actualRoot: string,
  actualHead: string,
): { readonly code: string; readonly message: string } | null {
  if (!actualRoot || canonicalWorktreeTurnKey(actualRoot) !== canonicalWorktreeTurnKey(cwd))
    return {
      code: "review_checkout_commit_mismatch",
      message:
        `Reviewer checkout ${cwd} is not an independent Git worktree for frozen delivery commit ${commit}; ` +
        "the cut must be reviewed at its frozen commit.",
    };
  if (actualHead !== commit)
    return {
      code: "review_checkout_commit_mismatch",
      message: actualHead
        ? `Reviewer checkout ${cwd} is at ${actualHead}, not the frozen delivery commit ${commit}; ` +
          "the cut must be reviewed at its frozen commit."
        : `Reviewer checkout ${cwd} has no readable Git HEAD for frozen delivery commit ${commit}; ` +
          "the cut must be reviewed at its frozen commit.",
    };
  return null;
}

export async function verifyReviewCheckout(cwd: string, commit: string): Promise<void> {
  if (!/^[0-9a-f]{40}$/u.test(commit))
    throw cellCodedError("review_checkout_commit_unavailable", "The frozen delivery commit is not a full Git SHA.");
  const head = await runProcessExitAsync(
      "git",
      ["-C", cwd, "rev-parse", "--show-toplevel", "HEAD"],
      undefined,
      { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      undefined,
      undefined,
      { timeoutMs: 30_000 },
    ),
    lines = head.exitCode === 0 ? head.stdout.trim().split(/\r?\n/u) : [],
    mismatch = reviewCheckoutHeadMismatch(cwd, commit, lines[0]?.trim() ?? "", lines[1]?.trim() ?? "");
  if (mismatch !== null) throw cellCodedError(mismatch.code, mismatch.message);
}

/**
 * A remote-edge checkout must judge its baseline against the current published main, not an old local ref.
 *
 * Only the default branch is fetched: its name already resolves locally (origin/HEAD, else the main
 * checkout's branch, through remoteDefaultBranch), so the refspec carries it and no other branch's
 * objects transfer. An unfiltered `fetch origin` also pulls every task branch, of which this
 * repository has dozens. When nothing local names a default branch, the unfiltered fetch is the only
 * way to ask the remote which branch that is, so that case keeps it.
 */
async function refreshDefaultBranch(rootDir: string): Promise<void> {
  // remoteDefaultBranch names the published copy (`origin/main`) or, unfetched, the local branch.
  const published = remoteDefaultBranch(rootDir),
    branch =
      published === null ? null : published.startsWith("origin/") ? published.slice("origin/".length) : published,
    refspec = branch ? `+refs/heads/${branch}:refs/remotes/origin/${branch}` : null;
  await runProcessExitAsync(
    "git",
    ["-C", rootDir, "fetch", "--quiet", "origin", ...(refspec ? [refspec] : [])],
    undefined,
    { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  ).then(
    () => undefined,
    () => undefined,
  );
}

// Checkout and publication run outside the repository writer. They share a turn per worktree path,
// so setup and branch/PR effects cannot overlap for that checkout; unrelated worktrees remain independent.
const worktreeTurns = new Map<string, Promise<void>>();
const reviewWorktreeGenerations = new Map<string, number>();

export function canonicalWorktreeTurnKey(cwd: string): string {
  const resolved = path.resolve(cwd),
    pending: string[] = [];
  let current = resolved;
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    pending.unshift(path.basename(current));
    current = parent;
  }
  const canonical = existsSync(current) ? path.join(realpathSync.native(current), ...pending) : resolved;
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function bumpReviewWorktreeGeneration(key: string): void {
  reviewWorktreeGenerations.set(key, (reviewWorktreeGenerations.get(key) ?? 0) + 1);
}

export function inWorktreeTurn<T>(cwd: string, work: () => Promise<T>): Promise<T> {
  const key = canonicalWorktreeTurnKey(cwd),
    turn = (worktreeTurns.get(key) ?? Promise.resolve()).then(work),
    settled = turn.then(
      () => undefined,
      () => undefined,
    );
  worktreeTurns.set(key, settled);
  void settled.then(() => {
    if (worktreeTurns.get(key) === settled) worktreeTurns.delete(key);
  });
  return turn;
}

/** What a person reads about a successful checkout: where, which branch, from which base, what setup ran. */
export function taskWorktreeCheckoutNote(checkout: TaskWorktreeCheckout): string {
  const ran = checkout.setup.ok ? checkout.setup.ran : [];
  return [
    `Worktree ${checkout.cwd} is checked out on ${checkout.branch}`,
    checkout.baseRef ? ` from ${checkout.baseRef}. ` : ". ",
    ran.length ? `Setup ran: ${ran.join("; ")}. ` : "",
    managedByHarness,
  ].join("");
}

export interface TaskWorktreeLifecycleInput {
  readonly readDispatchLifecycle?: DispatchLifecycleReader;
  readonly rootDir: string;
  readonly readTask: (taskId: string) => TaskV2 | null | undefined;
  readonly readPresetSnapshot: PresetSnapshotRead;
  readonly readWorktree: () => WorktreeSetupSettings;
  /** Stable acquisition revision after the start write; renewal leaves it unchanged. */
  readonly readLeaseAcquiredRevision?: (taskId: string, executionId: string) => number | null;
  /** Asks the repository for one background pass over the closed tasks' worktrees a write did not name. */
  readonly requestClosedWorktreeSweep?: () => void;
}

type TaskWorktreeAction = {
  readonly kind: string;
  readonly taskId?: unknown;
  readonly taskIds?: unknown;
  readonly executionId?: unknown;
  readonly dryRun?: unknown;
};

const executionBindingsDirectory = "harness-execution-bindings";

/** Node-local proof that the worktree was prepared for one execution. It lives in the worktree's
 * own git directory, so it never enters the ledger and cannot be forged by a document write. */
export interface TaskWorktreeExecutionBindingV2 {
  readonly schema: "task-worktree-execution-binding/v2";
  readonly taskId: string;
  readonly executionId: string;
  readonly acquiredRevision: number;
  readonly boundAt: string;
}

/** The latest canonical acquisition fences re-entry even when it reuses the execution id.
 * Lease CAS versions change on renewal; the interval's acquisition revision does not. The bounded
 * read returns that one row, so the check never walks the task's accumulated lease history. */
export function taskLeaseAcquiredRevision(
  projection: Pick<TaskProjection, "readLatestLeaseInterval">,
  taskId: string,
  executionId: string,
): number | null {
  const interval = projection.readLatestLeaseInterval(taskId);
  return interval?.executionId === executionId && interval.releasedRevision === null ? interval.acquiredRevision : null;
}

/** One file per execution: a rejected or competing start can only write its own id, never the
 * marker of the execution that currently holds the lease. */
export function taskWorktreeExecutionBindingPath(cwd: string, executionId: string): string {
  const gitPath = path.join(cwd, ".git"),
    gitDirectory = lstatSync(gitPath).isFile()
      ? path.resolve(cwd, /^gitdir: (.+)$/mu.exec(readFileSync(gitPath, "utf8"))![1]!.trim())
      : gitPath,
    fileName = `${Buffer.from(executionId, "utf8").toString("base64url")}.json`;
  return path.join(gitDirectory, executionBindingsDirectory, fileName);
}

export function writeTaskWorktreeExecutionBinding(
  cwd: string,
  taskId: string,
  executionId: string,
  acquiredRevision: number,
  boundAt = new Date().toISOString(),
): void {
  const file = taskWorktreeExecutionBindingPath(cwd, executionId),
    temporary = `${file}.tmp`;
  /* @gate-identity state-store/execution.worktree-binding */ mkdirSync(path.dirname(file), { recursive: true });
  // A failed write may leave complete bytes behind. Only the successful rename publishes proof;
  // the previous marker remains fenced out by its acquisition revision if preparation/publication fails.
  try {
    /* @gate-identity state-store/execution.worktree-binding */ writeFileSync(
      temporary,
      `${JSON.stringify({
        schema: "task-worktree-execution-binding/v2",
        taskId,
        executionId,
        acquiredRevision,
        boundAt,
      })}\n`,
    );
    /* @gate-identity state-store/execution.worktree-binding */ renameSync(temporary, file);
  } finally {
    /* @gate-identity state-store/execution.worktree-binding */ rmSync(temporary, { force: true });
  }
}

/** Resolves a managed detached review checkout path (`<rootDir>/.worktrees/.review/<task-id>/<sha>`) under realpath containment. */
export function resolveManagedReviewWorktreePath(rootDir: string, cwd: string): string | null {
  const reviewRoot = path.join(rootDir, ".worktrees", ".review"),
    resolvedRoot = existsSync(reviewRoot) ? resolveContainedPath(reviewRoot, ".") : null;
  if (resolvedRoot === null) return null;
  const entry = lstatSync(cwd, { throwIfNoEntry: false });
  if (!entry) return null;
  if (existsSync(cwd)) {
    const resolvedTarget = resolveContainedPath(reviewRoot, path.relative(reviewRoot, cwd));
    if (resolvedTarget === null || resolvedTarget === resolvedRoot) return null;
    const relative = path.relative(resolvedRoot, resolvedTarget),
      segments = relative.split(path.sep);
    if (
      path.isAbsolute(relative) ||
      segments.length !== 2 ||
      segments.some((segment) => !segment || segment === "." || segment === "..")
    )
      return null;
    return resolvedTarget;
  }
  if (!entry.isSymbolicLink()) return null;
  const base = path.basename(cwd),
    resolvedParent = resolveContainedPath(reviewRoot, path.relative(reviewRoot, path.dirname(cwd)));
  if (resolvedParent === null || !base || base === "." || base === "..") return null;
  const parentRel = path.relative(resolvedRoot, resolvedParent),
    parentSegments = parentRel.split(path.sep);
  if (
    path.isAbsolute(parentRel) ||
    parentSegments.length !== 1 ||
    !parentSegments[0] ||
    parentSegments[0] === "." ||
    parentSegments[0] === ".."
  )
    return null;
  return path.join(resolvedParent, base);
}

async function inspectPinnedReviewWorktree(
  rootDir: string,
  cwd: string,
  commit: string,
  statusArgs: readonly string[],
): Promise<string | null> {
  if (!/^[0-9a-f]{40}$/u.test(commit)) return "The frozen delivery commit is not a full Git SHA.";
  if (!isLinkedWorktree(cwd)) return `Reviewer checkout ${cwd} is not a linked Git worktree.`;
  const headResult = await reviewGit(cwd, "rev-parse", "--show-toplevel", "HEAD").then(
    (stdout) => ({ ok: true as const, stdout }),
    () => ({ ok: false as const, stdout: "" }),
  );
  if (!headResult.ok) return `Reviewer checkout ${cwd} failed rev-parse.`;
  const headLines = headResult.stdout.split(/\r?\n/u),
    mismatch = reviewCheckoutHeadMismatch(cwd, commit, headLines[0]?.trim() ?? "", headLines[1]?.trim() ?? "");
  if (mismatch !== null) return mismatch.message;
  const statusResult = await reviewGit(cwd, ...statusArgs).then(
    (stdout) => ({ ok: true as const, stdout }),
    () => ({ ok: false as const, stdout: "" }),
  );
  if (!statusResult.ok) return `Reviewer checkout ${cwd} failed git status.`;
  const layout = resolveHarnessLayout(rootDir),
    localRelative = path.relative(rootDir, layout.localRoot).split(path.sep).join("/"),
    authoredRelative = worktreeAuthoredRelative(layout).split(path.sep).join("/"),
    managedPrefixes = ["node_modules", localRelative, authoredRelative].filter(
      (value) => value.length > 0 && value !== ".",
    ),
    dirtyLines = statusResult.stdout.split(/\r?\n/u).filter((line) => {
      if (line.length === 0) return false;
      if (!line.startsWith("?? ")) return true;
      const entry = line
        .slice(3)
        .trim()
        .replace(/^"(.*)"$/u, "$1");
      return !managedPrefixes.some((prefix) => entry === prefix || entry.startsWith(`${prefix}/`));
    });
  return dirtyLines.length === 0 ? null : `Reviewer checkout ${cwd} has dirty entries.`;
}

/** Returns a defect description when `cwd` is not a healthy, clean independent linked Git worktree at `commit`. */
export function pinnedReviewWorktreeDefect(rootDir: string, cwd: string, commit: string): Promise<string | null> {
  return inspectPinnedReviewWorktree(rootDir, cwd, commit, ["status", "--porcelain", "--ignore-submodules=none"]);
}

/** Fallback reuse variant keeping tracked state & HEAD verified while tolerating attempt scratch files. */
export function fallbackReviewWorktreeDefect(rootDir: string, cwd: string, commit: string): Promise<string | null> {
  return inspectPinnedReviewWorktree(rootDir, cwd, commit, [
    "status",
    "--porcelain",
    "--ignore-submodules=none",
    "--untracked-files=no",
  ]);
}

async function cleanupInterruptedPinnedReviewWorktree(
  rootDir: string,
  target: string,
  timeoutMs = DEFAULT_REVIEW_WORKTREE_CHECKOUT_TIMEOUT_MS,
): Promise<void> {
  await removeManagedReviewWorktreeDirectory(rootDir, target, timeoutMs);
  await pruneStaleReviewWorktreeRegistration(rootDir, target);
}

async function removeManagedReviewWorktreeDirectory(
  rootDir: string,
  target: string,
  timeoutMs = DEFAULT_REVIEW_WORKTREE_CHECKOUT_TIMEOUT_MS,
): Promise<void> {
  const current = resolveManagedReviewWorktreePath(rootDir, target);
  if (current === null) return;
  await cleanupWorktreeSetup(current, rootDir).catch(() => undefined);
  await Promise.resolve()
    .then(() => unlinkWorktreeLedger(rootDir, current))
    .catch(() => undefined);
  await unlockTargetReviewWorktree(rootDir, current);
  await removeWorktreeAfterNodeModulesCleanup(current, () =>
    isLinkedWorktree(current) ? reviewWorktreeGit(rootDir, timeoutMs, "worktree", "remove", "--force", current) : null,
  );
  const remaining = resolveManagedReviewWorktreePath(rootDir, current);
  if (remaining !== null) removeMirrorEntry(remaining, true);
  await reviewGit(rootDir, "worktree", "prune", "--expire=now");
}

export interface ManagedReviewWorktreeEntry {
  readonly taskId: string;
  readonly entryName: string;
  readonly targetPath: string;
}

export interface ManagedReviewDirectoryScan {
  readonly reviewRoot: string;
  readonly emptyTaskDirectories: readonly string[];
  readonly entries: readonly ManagedReviewWorktreeEntry[];
}

/**
 * Enumerates detached review checkouts and empty task buckets under `<rootDir>/.worktrees/.review/`, reading only the
 * named tasks' buckets when a caller names them.
 */
export function scanManagedReviewDirectory(rootDir: string, taskIds?: readonly string[]): ManagedReviewDirectoryScan {
  const reviewRoot = path.join(rootDir, ".worktrees", ".review"),
    rootStat = lstatSync(reviewRoot, { throwIfNoEntry: false });
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink())
    return { reviewRoot, emptyTaskDirectories: [], entries: [] };
  const emptyTaskDirectories: string[] = [],
    entries: ManagedReviewWorktreeEntry[] = [];
  for (const taskId of [...new Set(taskIds ?? readdirSync(reviewRoot))].sort((a, b) => a.localeCompare(b))) {
    const taskDir = path.join(reviewRoot, taskId),
      bucket = lstatSync(taskDir, { throwIfNoEntry: false });
    if (!bucket?.isDirectory()) continue;
    const children = readdirSync(taskDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    if (children.length === 0) {
      emptyTaskDirectories.push(taskDir);
      continue;
    }
    for (const child of children) {
      const resolved = resolveManagedReviewWorktreePath(rootDir, path.join(taskDir, child.name));
      if (resolved !== null) entries.push({ taskId, entryName: child.name, targetPath: resolved });
    }
  }
  return { reviewRoot, emptyTaskDirectories, entries };
}

export function pendingWorktreeTurnUnder(directory: string, ignoreTurnKey?: string): boolean {
  const dirKey = canonicalWorktreeTurnKey(directory);
  for (const activeKey of worktreeTurns.keys()) {
    if (activeKey === ignoreTurnKey) continue;
    if (activeKey === dirKey || activeKey.startsWith(`${dirKey}${path.sep}`)) return true;
  }
  return false;
}

function pruneEmptyReviewDirectory(directory: string, ignoreTurnKey?: string): boolean {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return false;
  if (pendingWorktreeTurnUnder(directory, ignoreTurnKey)) return false;
  if (readdirSync(directory).length > 0) return false;
  removeEmptyWorktreeDirectory(directory);
  return true;
}

export function pruneEmptyReviewAncestors(rootDir: string, taskDirectory?: string, ignoreTurnKey?: string): void {
  if (taskDirectory) pruneEmptyReviewDirectory(taskDirectory, ignoreTurnKey);
  pruneEmptyReviewDirectory(path.join(rootDir, ".worktrees", ".review"), ignoreTurnKey);
}

export function matchesReviewWorktreeTarget(candidateCwd: string, bucketKey: string, targetKey: string): boolean {
  const cwdKey = canonicalWorktreeTurnKey(candidateCwd);
  return cwdKey === targetKey || cwdKey.startsWith(`${targetKey}${path.sep}`) || cwdKey === bucketKey;
}

export function activeReviewWorktreeBusyFromLifecycle(
  views: readonly DispatchLifecycleView[],
  entries: readonly ManagedReviewWorktreeEntry[],
): ReadonlySet<string> {
  const busy = new Set<string>();
  if (entries.length === 0 || views.length === 0) return busy;
  const prepared = entries.map((entry) => ({
    ...entry,
    targetKey: canonicalWorktreeTurnKey(entry.targetPath),
    bucketKey: canonicalWorktreeTurnKey(path.dirname(entry.targetPath)),
  }));
  for (const view of views) {
    const settled = view.policy.groupSettled && !view.policy.ownsWorkspace;
    if (settled) continue;
    const workspaceRef = view.attempt.workspaceRef,
      taskRef = view.attempt.task,
      role = taskRef?.role ?? null,
      boundTaskId = taskRef?.taskId ?? null;
    for (const item of prepared) {
      if (workspaceRef) {
        if (matchesReviewWorktreeTarget(workspaceRef, item.bucketKey, item.targetKey)) busy.add(item.targetKey);
      } else if (role === "reviewer" && boundTaskId === item.taskId) {
        busy.add(item.targetKey);
      }
    }
  }
  return busy;
}

/** Removes a detached reviewer snapshot after settlement; returns a diagnostic for the caller to record. */
export async function reclaimReviewWorktree(
  rootDir: string,
  cwd: string,
  shouldReclaim?: () => boolean,
): Promise<Error | null> {
  const target = resolveManagedReviewWorktreePath(rootDir, cwd);
  if (target === null) return null;
  const turnKey = canonicalWorktreeTurnKey(target),
    observedGeneration = reviewWorktreeGenerations.get(turnKey) ?? 0;
  return inWorktreeTurn(target, async () => {
    if ((reviewWorktreeGenerations.get(turnKey) ?? 0) !== observedGeneration) return null;
    if (shouldReclaim && !shouldReclaim()) return null;
    try {
      await removeManagedReviewWorktreeDirectory(rootDir, target);
      pruneEmptyReviewAncestors(rootDir, path.dirname(target), turnKey);
      return null;
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  });
}

/** A partial or corrupt file is `invalid`, not "no marker": the read must answer unobservable with
 * a named reason instead of throwing on a node-local write that was interrupted. */
export function readTaskWorktreeExecutionBinding(
  cwd: string,
  executionId: string,
): {
  readonly binding: TaskWorktreeExecutionBindingV2 | null;
  readonly invalid: boolean;
} {
  const file = taskWorktreeExecutionBindingPath(cwd, executionId);
  if (!existsSync(file)) return { binding: null, invalid: false };
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { binding: null, invalid: true };
  }
  const binding =
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { readonly schema?: unknown }).schema === "task-worktree-execution-binding/v2" &&
    typeof (value as { readonly taskId?: unknown }).taskId === "string" &&
    (value as { readonly taskId: string }).taskId.length > 0 &&
    typeof (value as { readonly executionId?: unknown }).executionId === "string" &&
    (value as { readonly executionId: string }).executionId.length > 0 &&
    Number.isInteger((value as { readonly acquiredRevision?: unknown }).acquiredRevision) &&
    Number((value as { readonly acquiredRevision: number }).acquiredRevision) >= 0 &&
    typeof (value as { readonly boundAt?: unknown }).boundAt === "string" &&
    (value as { readonly executionId: string }).executionId === executionId
      ? (value as TaskWorktreeExecutionBindingV2)
      : null;
  return { binding, invalid: binding === null };
}

/**
 * A start checks its worktree out and prepares it before the start is queued for writing, so a setup step that
 * fails or times out refuses the start while a long install never holds the repository write queue; the queue
 * receives only the start itself. The returned function adds what the checkout did to the applied start. Null
 * when the write starts no task on this node: only a locally executed write acts on this node's checkout — a
 * write forwarded from another node leaves that node's checkout to that node.
 */
export function prepareTaskStartWorktree(
  input: TaskWorktreeLifecycleInput,
  action: TaskWorktreeAction,
  source: unknown,
  stackedCommit?: string,
): Promise<(receipt: WriteReceipt) => WriteReceipt> | null {
  if (source !== "local" || action.dryRun === true || action.kind !== "task-start" || typeof action.taskId !== "string")
    return null;
  const executionId =
    typeof action.executionId === "string" && action.executionId.length > 0 ? action.executionId : null;
  return checkoutOnStart(input, action.taskId, stackedCommit).then((checkout) => (receipt) => {
    if (receipt.outcome !== "applied") return receipt;
    // Authorization and the lifecycle CAS already succeeded. The marker is published last, and a
    // write failure is a warning on the applied receipt: reads stay unobservable rather than a
    // committed start being reported as rejected.
    let warnings = checkout.warnings;
    if (checkout.cwd !== null && executionId !== null) {
      const acquiredRevision = input.readLeaseAcquiredRevision?.(action.taskId as string, executionId);
      if (acquiredRevision === null || acquiredRevision === undefined) {
        warnings = [
          ...warnings,
          `Worktree ${checkout.cwd} was checked out but its lease generation was not readable. ` +
            "Execution reads for this start remain unobservable.",
        ];
      } else {
        try {
          writeTaskWorktreeExecutionBinding(checkout.cwd, action.taskId as string, executionId, acquiredRevision);
        } catch (error) {
          consumeKnownError(error);
          warnings = [
            ...warnings,
            `Worktree ${checkout.cwd} was checked out but its execution marker was not written: ${errorText(error)}. ` +
              "Execution reads for this start remain unobservable.",
          ];
        }
      }
    }
    return withNotes(receipt, checkout.notes, warnings);
  });
}

/**
 * An applied write that closes a task (done, cancelled, archived) reclaims its worktree on this node. A reclaim
 * failure never undoes the lifecycle write: it comes back as a warning. The write turn touches only the tasks it
 * names, so its cost does not follow how many worktrees this node still holds; every other closed task's worktree
 * is retried by the background sweep the close requests, and one retained for uncommitted changes goes once clean.
 */
export async function applyTaskWorktreeLifecycle(
  input: TaskWorktreeLifecycleInput,
  action: TaskWorktreeAction,
  source: unknown,
  write: () => Promise<WriteReceipt>,
): Promise<WriteReceipt> {
  const receipt = await write();
  if (receipt.outcome !== "applied" || source !== "local" || action.dryRun === true) return receipt;
  const taskIds =
    typeof action.taskId === "string"
      ? [action.taskId]
      : Array.isArray(action.taskIds)
        ? action.taskIds.filter((id): id is string => typeof id === "string")
        : [];
  if (
    !taskIds.some((taskId) => {
      const task = input.readTask(taskId);
      return task ? taskClosed(task) : false;
    })
  )
    return receipt;
  let settled = receipt;
  const named = [
    ...(await reclaimClosedTaskWorktrees(input, taskIds)),
    ...(await reclaimClosedReviewWorktrees(input, () => closedReviewEntries(input, taskIds))),
  ];
  input.requestClosedWorktreeSweep?.();
  for (const row of named) {
    if (row.result.outcome === "retained") settled = withNotes(settled, [], [row.detail!]);
    else if (row.result.outcome === "removed")
      settled = withNotes(
        settled,
        [row.detail ?? `Worktree ${row.worktree.cwd} and branch ${row.worktree.branch} removed.`],
        [],
      );
  }
  return settled;
}

/** One reconciliation row: what this node still holds for a closed task, and what the reclaim did to it. */
export interface ReconciledTaskWorktree {
  readonly taskId: string;
  readonly worktree: ManagedWorktree;
  readonly result: WorktreeReclaim;
  readonly detail: string | null;
}

async function reclaimClosedTaskWorktrees(
  input: TaskWorktreeLifecycleInput,
  taskIds: Iterable<string>,
): Promise<readonly ReconciledTaskWorktree[]> {
  const rows: ReconciledTaskWorktree[] = [];
  for (const taskId of new Set(taskIds)) {
    const binding = closedTaskWorktreeBinding(input, taskId),
      row = binding && (await reclaimClosedTaskWorktree(input.rootDir, taskId, binding));
    if (row) rows.push(row);
  }
  return rows;
}

function closedTaskWorktreeBinding(input: TaskWorktreeLifecycleInput, taskId: string): TaskWorktreeBindingV1 | null {
  const task = input.readTask(taskId);
  return task && taskClosed(task) ? taskWorktreeBinding(task, input.readPresetSnapshot) : null;
}

/** What one pass found: rows it could settle by reading, and each removal for the repository to run in a write turn. */
export interface ClosedTaskWorktreePass {
  readonly rows: readonly ReconciledTaskWorktree[];
  readonly reclaims: readonly (() => Promise<readonly ReconciledTaskWorktree[]>)[];
}

/**
 * The reentrant pass a daemon start and every close request: every directory under this node's `.worktrees/` names a
 * task, and each task the ledger says is closed has its worktree reclaimed. Inputs come from the shared ledger; the
 * directories are this node's own — each node reconciles only what it holds.
 *
 * `kept` holds the worktrees an earlier pass judged in full and kept for the work they hold; the repository carries
 * it across passes. Such a worktree costs one background read per pass and is reclaimed only once that work is gone.
 * Each reclaim rereads the task, so one reopened meanwhile keeps its checkout.
 */
export async function closedTaskWorktreePass(
  input: TaskWorktreeLifecycleInput,
  kept: Set<string>,
): Promise<ClosedTaskWorktreePass> {
  const rows: ReconciledTaskWorktree[] = [],
    reclaims: (() => Promise<readonly ReconciledTaskWorktree[]>)[] = [];
  for (const taskId of worktreeDirectories(input.rootDir)) {
    const binding = closedTaskWorktreeBinding(input, taskId);
    if (!binding) continue;
    const cwd = path.join(input.rootDir, binding.path);
    const held = kept.has(cwd) ? await stillKeptWorktree(cwd) : null;
    if (held) {
      // Work already reported stays quiet; a state that could not be read is named on every pass.
      if (!retainedForItsWork(held)) {
        const worktree = { cwd, branch: binding.branch, baseRef: binding.branch };
        rows.push({ taskId, worktree, result: held, detail: reclaimDetail("Worktree", worktree, held) });
      }
      continue;
    }
    reclaims.push(async () => {
      const reclaimed = await reclaimClosedTaskWorktrees(input, [taskId]);
      if (reclaimed.some(({ result }) => retainedForItsWork(result))) kept.add(cwd);
      return reclaimed;
    });
  }
  for (const emptyDirectory of scanManagedReviewDirectory(input.rootDir).emptyTaskDirectories)
    pruneEmptyReviewDirectory(emptyDirectory);
  pruneEmptyReviewAncestors(input.rootDir);
  for (const { taskId, targetPath } of closedReviewEntries(input))
    reclaims.push(() =>
      reclaimClosedReviewWorktrees(input, () =>
        closedReviewEntries(input, [taskId]).filter((entry) => entry.targetPath === targetPath),
      ),
    );
  return { rows, reclaims };
}

/**
 * One sweep at a time. A request made while one runs returns at once and is answered by another pass right after it:
 * the running pass may already have gone past the worktree that request is about.
 */
export function closedWorktreeSweeper(sweep: () => Promise<void>, closed: () => boolean): () => Promise<void> {
  let running = false,
    requested = false;
  return async () => {
    requested = true;
    if (running) return;
    running = true;
    try {
      while (requested && !closed()) {
        requested = false;
        await sweep();
      }
    } finally {
      running = false;
    }
  };
}

function taskClosedInLedger(input: TaskWorktreeLifecycleInput, taskId: string): boolean {
  const task = input.readTask(taskId);
  return task !== null && task !== undefined && taskClosed(task);
}

function retainedReviewWorktreeRow(entry: ManagedReviewWorktreeEntry, reason: string): ReconciledTaskWorktree {
  return {
    taskId: entry.taskId,
    worktree: { cwd: entry.targetPath, branch: entry.entryName, baseRef: entry.entryName },
    result: { outcome: "retained", reason },
    detail: `Review worktree retained at ${entry.targetPath} (${reason}).`,
  };
}

async function collectActiveDispatchViews(
  read: DispatchLifecycleReader,
): Promise<{ readonly ready: true; readonly views: readonly DispatchLifecycleView[] } | { readonly ready: false }> {
  const views: DispatchLifecycleView[] = [],
    seen = new Set<string>();
  let cursor: string | undefined;
  while (true) {
    const page = await read({
      by: "active",
      limit: DISPATCH_LIFECYCLE_PAGE_LIMIT,
      ...(cursor ? { cursor } : {}),
    });
    if (page.status !== "ready") return { ready: false };
    views.push(...page.rows);
    if (!page.nextCursor || seen.has(page.nextCursor)) return { ready: true, views };
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

/** The review checkouts this node holds for closed tasks, limited to the named tasks when a caller names them. */
function closedReviewEntries(
  input: TaskWorktreeLifecycleInput,
  taskIds?: readonly string[],
): readonly ManagedReviewWorktreeEntry[] {
  return scanManagedReviewDirectory(input.rootDir, taskIds).entries.filter(({ taskId }) =>
    taskClosedInLedger(input, taskId),
  );
}

/** Removes the review checkouts `read` names at the moment of the turn, unless a dispatch still uses one. */
async function reclaimClosedReviewWorktrees(
  input: TaskWorktreeLifecycleInput,
  read: () => readonly ManagedReviewWorktreeEntry[],
): Promise<readonly ReconciledTaskWorktree[]> {
  const candidates = read();
  if (candidates.length === 0) return [];
  let lifecycleViews: readonly DispatchLifecycleView[] = [];
  if (input.readDispatchLifecycle) {
    const observed = await collectActiveDispatchViews(input.readDispatchLifecycle);
    if (!observed.ready) {
      return candidates.map((entry) => retainedReviewWorktreeRow(entry, "dispatch lifecycle projection pending"));
    }
    lifecycleViews = observed.views;
  }
  const busyByLifecycle = activeReviewWorktreeBusyFromLifecycle(lifecycleViews, candidates),
    rows: ReconciledTaskWorktree[] = [];
  for (const entry of candidates) {
    const targetKey = canonicalWorktreeTurnKey(entry.targetPath);
    if (busyByLifecycle.has(targetKey) || pendingWorktreeTurnUnder(entry.targetPath)) {
      rows.push(retainedReviewWorktreeRow(entry, "active review runtime"));
      continue;
    }
    const failure = await reclaimReviewWorktree(
      input.rootDir,
      entry.targetPath,
      () => !pendingWorktreeTurnUnder(entry.targetPath, targetKey),
    );
    if (failure !== null) {
      rows.push(retainedReviewWorktreeRow(entry, `cleanup failed: ${failure.message}`));
      continue;
    }
    if (lstatSync(entry.targetPath, { throwIfNoEntry: false }) !== undefined) {
      rows.push(retainedReviewWorktreeRow(entry, "active review runtime"));
      continue;
    }
    rows.push({
      taskId: entry.taskId,
      worktree: { cwd: entry.targetPath, branch: entry.entryName, baseRef: entry.entryName },
      result: { outcome: "removed", archiveTag: null, unmergedCommits: 0 },
      detail: `Review worktree ${entry.targetPath} removed.`,
    });
  }
  return rows;
}

/**
 * Reclaims what this node holds for one closed task: the one rule a close, a sweep and an edge's mirror
 * sync all end a task worktree by. Null when this node has no checkout of it, or no default branch to judge by.
 */
export async function reclaimClosedTaskWorktree(
  rootDir: string,
  taskId: string,
  binding: TaskWorktreeBindingV1,
): Promise<ReconciledTaskWorktree | null> {
  const cwd = path.join(rootDir, binding.path),
    baseRef = existsSync(cwd) ? repositoryBaseRef(rootDir) : null;
  if (!baseRef) return null;
  const worktree: ManagedWorktree = { cwd, branch: binding.branch, baseRef },
    result = await reclaimManagedWorktree(rootDir, worktree);
  return { taskId, worktree, result, detail: reclaimDetail("Worktree", worktree, result) };
}

/**
 * One background pass over an attached repository: logs what it settled by reading and returns each removal, which logs
 * its own outcome. The repository runs every removal in a write turn of its own, so other writes interleave.
 */
export async function reconcileAbandonedTaskWorktrees(
  input: TaskWorktreeLifecycleInput,
  kept: Set<string>,
): Promise<readonly (() => Promise<void>)[]> {
  const report = (rows: readonly ReconciledTaskWorktree[]): void => {
      for (const { worktree, result, detail } of rows) {
        if (result.outcome === "absent") continue;
        const note = detail ?? `Worktree ${worktree.cwd} and branch ${worktree.branch} removed.`;
        (result.outcome === "retained" ? console.warn : console.log)(`[task-worktree] ${note}`);
      }
    },
    pass = await closedTaskWorktreePass(input, kept);
  report(pass.rows);
  return pass.reclaims.map((reclaim) => async () => report(await reclaim()));
}

/** The directories under this node's `.worktrees/`; each task-bound one is named by its task id. */
export function worktreeDirectories(rootDir: string): readonly string[] {
  const directory = path.join(rootDir, ".worktrees");
  return existsSync(directory)
    ? readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== ".review")
        .map((entry) => entry.name)
    : [];
}

async function checkoutOnStart(
  input: TaskWorktreeLifecycleInput,
  taskId: string,
  stackedCommit?: string,
): Promise<{ readonly notes: readonly string[]; readonly warnings: readonly string[]; readonly cwd: string | null }> {
  const binding = openTaskWorktreeBinding(input.readTask(taskId), input.readPresetSnapshot);
  if (!binding) {
    if (stackedCommit !== undefined)
      throw cellCodedError("invalid_proof", "A stacked task requires a managed worktree.");
    return { notes: [], warnings: [], cwd: null };
  }
  let checkout: TaskWorktreeCheckout | null;
  try {
    checkout = await checkoutTaskWorktree(
      input.rootDir,
      taskId,
      binding,
      input.readWorktree(),
      undefined,
      stackedCommit,
      { readDispatchLifecycle: input.readDispatchLifecycle },
    );
  } catch (error) {
    // A start is not a provider launch and must not block the lifecycle write on a workspace it did not get: an
    // explicit start records the decision this node runs the task in, including "no checkout here". The dispatch
    // boundary still refuses an unstarted task whose binding cannot be materialized (issue #4431).
    if (stackedCommit !== undefined) throw error;
    if ((error as Error & { readonly code?: unknown })?.code === "worktree_base_unavailable")
      return { notes: [`No worktree on this node: ${errorText(error)}`], warnings: [], cwd: null };
    return {
      notes: [],
      warnings: [`Worktree ${binding.path} was not checked out: ${errorText(error)}`],
      cwd: null,
    };
  }
  if (!checkout)
    return {
      notes: [
        hasGitWorkTree(input.rootDir)
          ? `No worktree on this node: ${input.rootDir} has no default-branch commit, so work stays in ` +
            `${input.rootDir}. Create the repository's first commit (or push its default branch) before dispatching ` +
            "a task that needs a worktree."
          : `No worktree on this node: it is not a Git work tree, so work stays in ${input.rootDir}. ` +
            "dec_BBA713052997C3EF5F5D3DD952 CH3 records no workspace on a Git-less edge.",
      ],
      warnings: [],
      cwd: null,
    };
  if (!checkout.setup.ok)
    throw cellCodedError(
      "worktree_setup_failed",
      worktreeSetupFailure(checkout.cwd, checkout.setup, `run ha task start ${taskId} again`, checkout.baseRef),
    );
  return { notes: [taskWorktreeCheckoutNote(checkout)], warnings: [], cwd: checkout.cwd };
}

function withNotes(receipt: WriteReceipt, notes: readonly string[], warnings: readonly string[]): WriteReceipt {
  const summary = (receipt as { readonly summary?: unknown }).summary;
  return {
    ...receipt,
    ...(notes.length
      ? { summary: [typeof summary === "string" ? summary : null, ...notes].filter(Boolean).join("\n") }
      : {}),
    ...(warnings.length ? { warnings: [...(receipt.warnings ?? []), ...warnings] } : {}),
  };
}

/** Closed is the same judgment wherever the two fields come from: a projection here, a mirrored package on an edge. */
export function taskClosed(task: {
  readonly status: TaskV2["status"];
  readonly packageDisposition?: string | undefined;
}): boolean {
  return taskClosedFromProjection(task);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Recheck the prepared immutable anchor immediately before runtime admission. */
export async function verifyHandoffWorktree(cwd: string, acceptedCommit: string): Promise<void> {
  const git = (...args: string[]) =>
    runProcessTextAsync(
      "git",
      ["-C", cwd, ...args],
      undefined,
      { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      undefined,
      undefined,
      { timeoutMs: 30_000 },
    );
  if ((await git("status", "--porcelain")).trim())
    throw cellCodedError("runtime_handoff_workspace_dirty", "Handoff requires a clean worktree.");
  if ((await git("rev-parse", "HEAD")).trim() !== acceptedCommit)
    throw cellCodedError("runtime_handoff_sha_mismatch", "Worktree HEAD differs from the accepted handoff SHA.");
}

export function taskWorktreeInput(
  cell: Pick<RepoCellOperationalContext, "rootDir" | "projection" | "settings"> &
    Partial<Pick<RepoCellOperationalContext, "requestClosedWorktreeSweep">>,
): TaskWorktreeLifecycleInput {
  return {
    rootDir: cell.rootDir,
    readTask: (taskId) => cell.projection.read(taskId).snapshot.task,
    readPresetSnapshot: presetSnapshotReader(cell.projection),
    readWorktree: () => cell.settings.read().worktree,
    readDispatchLifecycle: (query) => cell.projection.readDispatchLifecycle(query),
    requestClosedWorktreeSweep: cell.requestClosedWorktreeSweep,
    readLeaseAcquiredRevision: (taskId, executionId) => taskLeaseAcquiredRevision(cell.projection, taskId, executionId),
  };
}
