import { consumeKnownError, readDaemonRegistry } from "@harness-anything/kernel";
import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { makeRecoveryProbe } from "./recovery-state.ts";
import { observeDaemonOperation } from "./daemon-operation.ts";
import { latchReprobeThrottleMs } from "./repo-cell.ts";
import type { DaemonHostRegistryContext } from "./daemon-host-context.ts";
import type { RegisteredRepoInput } from "./daemon-host-context.ts";

const initialAttachConcurrency = daemonRuntimePolicy.defaultValue.daemon.initialAttachConcurrency;

// Host-level latch self-heal, mirroring RepoCell's attemptRecovery cadence: a repo parked in
// `unavailable` is re-opened (openRegistered) when a command touches it, throttled to one probe
// per interval; a fresh latch earns one immediate probe, a failed probe keeps its stamp. Success
// moves the repo into `cells` and out of `unavailable`; failure refreshes the reported cause.
export async function attemptHostRecovery(context: DaemonHostRegistryContext, repoId: string): Promise<void> {
  await context.waitForWarming(repoId);
  if (context.cells.has(repoId) || context.warming.has(repoId) || !context.unavailable.has(repoId)) return;
  const probe = context.unavailableProbes.get(repoId) ?? makeRecoveryProbe(latchReprobeThrottleMs);
  context.unavailableProbes.set(repoId, probe);
  if (!probe.begin(Date.parse(context.now()))) return;
  const repo = readDaemonRegistry({ userRoot: context.input.userRoot }).repos.find(
    (repo): repo is typeof repo & RegisteredRepoInput =>
      repo.repoId === repoId && repo.state === "enabled" && repo.mode !== "remote-proxy" && repo.canonicalRoot !== null,
  );
  if (!repo) return;
  if (context.pruneMissingRoot(repo)) {
    context.unavailable.delete(repoId);
    context.unavailableProbes.delete(repoId);
    return;
  }
  try {
    await observeDaemonOperation({ method: "repo.recovery", repoId, actor: "daemon" }, () =>
      context.openRegistered(repo),
    );
    context.unavailableProbes.delete(repoId);
  } catch (error) {
    consumeKnownError(error);
    context.unavailable.set(repoId, context.unavailableStatus(repoId, repo.canonicalRoot, repo.mode, error));
  }
}

export async function waitForWarming(context: DaemonHostRegistryContext, repoId: string): Promise<void> {
  const settlement = context.warmingSettlements.get(repoId);
  if (!settlement) return;
  // A stop request cannot make an attachment usable. Avoid starting the scheduler
  // behind a request that is already bounded to return `repo_warming`; the scheduler
  // refresh can otherwise consume that same request's deadline before the timer fires.
  context.initialAttachPriority = repoId;
  context.prioritizeInitialAttachment(repoId);
  if (!context.closing && !context.input.shutdownRequested?.()) void context.startInitialAttachments();
  await new Promise<void>((resolve) => {
    // A command may wait for an in-flight attach, but it must return before the attach
    // lifecycle can cross its settlement boundary during the same request. Keep the established
    // five-second POSIX window (wider on Windows where spawning a worker thread and opening SQLite
    // regularly exceeds 5s under load) while honoring shorter budgets used by focused tests.
    const warmingWindowMs = process.platform === "win32" ? 15_000 : 5_000;
    const timer = setTimeout(resolve, Math.min(context.attachTimeoutMs, warmingWindowMs));
    void settlement.promise.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export function startInitialAttachments(context: DaemonHostRegistryContext): Promise<void> {
  if (context.initialAttachments) return context.initialAttachments;
  context.initialAttachments = new Promise((resolve) =>
    setImmediate(() => {
      void context.attachInitial().then(resolve);
    }),
  );
  return context.initialAttachments;
}

export async function attachInitial(context: DaemonHostRegistryContext): Promise<void> {
  const startedAt = performance.now();
  const pending = [...context.repos];
  const prioritize = (repoId: string): void => {
    const index = pending.findIndex((repo) => repo.repoId === repoId);
    if (index > 0) pending.unshift(...pending.splice(index, 1));
  };
  context.prioritizeInitialAttachment = prioritize;
  if (context.initialAttachPriority !== null) prioritize(context.initialAttachPriority);

  let pruned = 0;
  const attachNext = async (): Promise<void> => {
    for (;;) {
      const repo = pending.shift();
      if (!repo) return;
      if (context.closing || context.input.shutdownRequested?.()) return;
      if (!context.warming.has(repo.repoId)) continue;
      if (context.pruneMissingRoot(repo)) {
        pruned += 1;
        continue;
      }
      await context
        .openRegistered(repo, {
          attachIndex: context.repos.indexOf(repo) + 1,
          attachTotal: context.repos.length,
        })
        .catch((error: unknown) =>
          context.latchUnavailable(
            repo.repoId,
            context.unavailableStatus(repo.repoId, repo.canonicalRoot, repo.mode, error),
          ),
        );
    }
  };
  await Promise.all(Array.from({ length: Math.min(initialAttachConcurrency, pending.length) }, () => attachNext()));
  context.input.recordLifecycle?.({
    event: "attachments_settled",
    attachTotal: context.repos.length,
    attached: context.repos.filter((repo) => context.cells.has(repo.repoId)).length,
    unavailable: context.repos.filter((repo) => context.unavailable.has(repo.repoId)).length,
    pruned,
    durationMs: performance.now() - startedAt,
  });
}
