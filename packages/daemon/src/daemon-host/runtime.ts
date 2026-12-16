import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRpcMetricsAccumulator, readDaemonRegistry } from "@harness-anything/kernel";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import { localUserDaemonEndpoint } from "./client/local-daemon-target.ts";
import { parseDaemonAttachTimeoutMs } from "./attach-timeout.ts";
import { acquireDaemonSingleton, daemonPidPath, daemonProcessAlive, readLockPid } from "./daemon-singleton.ts";
import { edgeAutoUpgradeLockPath } from "./edge-auto-upgrade-config.ts";
import { readEdgeUpgradeState } from "./client/edge-upgrade-support.ts";
import type { openDaemonHost } from "./daemon-host-open.ts";
import type { openDaemonRequestLog } from "./request-log.ts";
import { openDaemonLifecycleLog } from "./lifecycle-log.ts";
import { openDaemonConnLog, type DaemonTrafficLogEntry } from "./conn-log.ts";
import {
  createBoundedMemorySampler,
  resolveDaemonMetricsConfig,
  startDaemonMetricsServer,
  type BoundedMemorySampler,
  type DaemonMetricsHttpConfig,
  type DaemonMetricsServer,
} from "./metrics-http-server.ts";
import {
  daemonBuildStamp,
  daemonPackageVersion,
  observeDaemonBuild,
  type DaemonBuildObserver,
} from "./build-identity.ts";
import { firstWorkspaceLinkFinding, workspaceLinkFailure } from "./workspace-link-integrity.ts";
import { runtimePidIsAlive } from "../runtime-engine/runtime-process-liveness.ts";
import { formatWindowsDefenderAdvisory, probeWindowsDefenderExclusions } from "./windows-defender-preflight.ts";
import { createUnixSocketTransportServer } from "./transport/unix-socket.ts";
import type { DaemonHostOpenInput } from "./daemon-host-types.ts";
import type { DaemonLifecycleEntry, DaemonLifecycleRecorder } from "./lifecycle-log.ts";
import type { DaemonBuildDrainStatus } from "./protocol/daemon-protocol.contract.ts";
import type { openDaemonDiagnostics } from "./daemon-diagnostics.ts";

export interface RunningDaemon {
  readonly endpoint: string;
  readonly metricsEndpoint?: string;
  readonly probeEndpoint?: string;
  readonly stop: () => Promise<void>;
}
export interface DaemonServeDeferred {
  readonly pid: number | null;
  readonly endpoint: string;
  readonly witness: "unix-socket" | "singleton-lock";
}
export type DaemonServeStart = RunningDaemon | DaemonServeDeferred;
/** Teardown must reach the lock even when an earlier step rejects; resident supersession keeps
 *  its pid until process exit. A teardown failure must not mask the drain's own rejection. */
async function settleTeardownStep(step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (error) {
    // The caller is already unwinding and the remaining teardown matters more than this step's reason.
    consumeKnownError(error);
  }
}

export async function startDaemon(input: {
  readonly daemonId: string;
  readonly userRoot: string;
  readonly endpoint?: string;
  readonly runtimeFile?: string;
  readonly buildObserver?: DaemonBuildObserver;
  readonly shutdownRequested?: () => boolean;
  readonly requestShutdown?: () => void;
  readonly attachTimeoutMs?: number;
  readonly openCell?: DaemonHostOpenInput["openCell"];
  readonly runtimeDiscover?: DaemonHostOpenInput["runtimeDiscover"];
  readonly runtimeEnv?: NodeJS.ProcessEnv;
  readonly runtimeAuthWarmup?: DaemonHostOpenInput["runtimeAuthWarmup"];
  readonly cloudRuntime?: DaemonHostOpenInput["cloudRuntime"];
  /** Reads the operator's GitHub token once per launch; set by the resident daemon entry. */
  readonly runtimeGithubToken?: DaemonHostOpenInput["runtimeGithubToken"];
  readonly runtimeCredentialPort?: DaemonHostOpenInput["runtimeCredentialPort"];
  readonly oidc?: DaemonHostOpenInput["oidc"];
  readonly managedRbac?: DaemonHostOpenInput["managedRbac"];
  /** Optional platform skill evaluation capability supplied by the daemon composition root. */
  readonly skillEval?: DaemonHostOpenInput["skillEval"];
  readonly skillEvalRunner?: DaemonHostOpenInput["skillEvalRunner"];
  /** Called after a build-superseded exit released the socket and singleton, so the resident
   * entry can hand the slot to the disk build. */
  readonly onSupersededExit?: () => void | Promise<void>;
  /** A failed handoff may leave writers alive: a resident must exit before its replacement opens them. */
  readonly onSupersededFailure?: () => void | Promise<void>;
  readonly buildSupersessionEnabled?: boolean;
  /** Resident entries retain the outgoing pid until actual process exit for force-stop discovery. */
  readonly retainPidUntilExit?: boolean;
  readonly shutdownDeadlineMs?: number;
  readonly shutdownDeadlineExceeded?: () => void;
  readonly fleetDrainDeadlineMs?: number;
  /** Optional opt-in read-only Prometheus/health HTTP listener. Defaults to HARNESS_DAEMON_METRICS_* env. */
  readonly metrics?: DaemonMetricsHttpConfig | null;
  /** When true, /readyz requires external/managed identity configuration before reporting ready. */
  readonly requireIdentityReady?: boolean;
  /** Optional strict storage backend policy (defaults to HARNESS_STORAGE_BACKEND env when set). */
  readonly requiredStorageBackend?: DaemonHostOpenInput["requiredStorageBackend"];
  /** Minimum interval (ms) between live upstream OIDC re-verifications while already ready. */
  readonly identityReadyReverifyIntervalMs?: DaemonHostOpenInput["identityReadyReverifyIntervalMs"];
}): Promise<DaemonServeStart> {
  parseDaemonAttachTimeoutMs(input.attachTimeoutMs, "attachTimeoutMs");
  const endpoint = input.endpoint ?? localUserDaemonEndpoint(input.userRoot, input.daemonId);
  // The singleton claim precedes every workspace attachment and the socket
  // bind, so the socket and the workspace writer locks can only ever share
  // one holder.
  const singleton = await acquireDaemonSingleton({ userRoot: input.userRoot, daemonId: input.daemonId, endpoint });
  if (singleton.claim === "incumbent") return { pid: singleton.pid, endpoint, witness: singleton.witness };
  try {
    const finding = firstWorkspaceLinkFinding(
      readDaemonRegistry({ userRoot: input.userRoot })
        .repos.filter((repo) => repo.state === "enabled" && repo.mode === "local" && repo.canonicalRoot !== null)
        .map((repo) => repo.canonicalRoot!),
    );
    if (finding) throw workspaceLinkFailure(finding);
  } catch (error) {
    singleton.release();
    throw error;
  }
  const pidPath = daemonPidPath(input.userRoot, input.daemonId);
  /* @gate-identity state-store/runtime-instance.daemon-pid */ mkdirSync(path.dirname(pidPath), { recursive: true });
  /* @gate-identity state-store/runtime-instance.daemon-pid */ writeFileSync(pidPath, `${process.pid}\n`, "utf8");
  const lifecycle = openDaemonLifecycleLog({ userRoot: input.userRoot, daemonId: input.daemonId });
  const build = daemonBuildStamp();
  const packageVersion = daemonPackageVersion();
  const buildObserver = input.buildObserver ?? observeDaemonBuild(input.runtimeFile);
  lifecycle.record({ event: "process_start", endpoint, ...buildObserver.status() });
  // Connection- and request-level traffic sink; async by design so the socket hot path never waits on disk.
  const connLog = openDaemonConnLog({ userRoot: input.userRoot, daemonId: input.daemonId });
  const startedMonotonicNs = process.hrtime.bigint();
  const rpcMetrics = createRpcMetricsAccumulator();
  const recordTraffic = (entry: DaemonTrafficLogEntry): void => {
    rpcMetrics.observeDuration(Math.max(0, entry.durationMs) / 1_000, entry.ok);
    connLog.request(entry);
  };
  let observation: typeof import("./daemon-operation.ts");
  let diagnostics: Awaited<ReturnType<typeof openDaemonDiagnostics>> | undefined;
  let memorySampler: BoundedMemorySampler | undefined;
  let metricsServer: DaemonMetricsServer | undefined;
  const metricsConfig = input.metrics === undefined ? resolveDaemonMetricsConfig(process.env) : input.metrics;
  const metricsExposed = metricsConfig !== null && metricsConfig.exposeMetrics !== false;
  let host: Awaited<ReturnType<typeof openDaemonHost>> | undefined,
    requestLog: ReturnType<typeof openDaemonRequestLog> | null = null,
    transport: ReturnType<typeof createUnixSocketTransportServer> | undefined,
    stopPromise: Promise<void> | null = null,
    activeRequests = 0,
    activeFleetRequests = 0,
    drainCheckScheduled = false,
    buildSupersessionObserved = false,
    socketBound = false,
    stopping = false;
  let fleetDrainDeadline: ReturnType<typeof setTimeout> | undefined;
  let buildDrainRecheck: ReturnType<typeof setInterval> | undefined;
  let fleetDrainExpired = false;
  const runtimeProcessPids = new Map<string, number>();
  const hasRemoteEdge = (): boolean =>
    readDaemonRegistry({ userRoot: input.userRoot }).repos.some(
      (repo) => repo.state === "enabled" && repo.mode === "remote-edge",
    );
  const canSupersedeBuild = (): boolean => {
    const build = buildObserver.status();
    if (!build.drifted || input.buildSupersessionEnabled === false) return false;
    if (!hasRemoteEdge()) return true;
    const state = readEdgeUpgradeState(input.userRoot);
    const pid = readLockPid(edgeAutoUpgradeLockPath(input.userRoot));
    return (
      build.diskBuildId !== null &&
      state?.outcome === "in_progress" &&
      state.targetCommit === build.diskBuildId &&
      pid !== null &&
      pid === state.handoffPid &&
      daemonProcessAlive(pid)
    );
  };
  const buildDraining = (): boolean => input.buildSupersessionEnabled !== false && buildSupersessionObserved;
  const buildDrainStatus = (): DaemonBuildDrainStatus => {
    const repos = host?.status().repos ?? [];
    return {
      // Previous-version protocol telemetry; remove 2026-12-07. Pure OS observation for the
      // outgoing daemon notice, never a dispatch lifecycle or drain condition.
      liveRuntimeSessions: [...runtimeProcessPids.values()].filter(runtimePidIsAlive).length,
      pendingWrites: repos.reduce((total, repo) => total + (repo.queueDepth ?? 0), 0),
      attachingRepositories: repos.filter((repo) => repo.state === "warming").length,
    };
  };
  let supersessionFailure: Promise<void> | null = null;
  const notifySupersessionFailure = (): Promise<void> =>
    (supersessionFailure ??= (async () => {
      const [recovery] = await Promise.allSettled([Promise.resolve().then(() => input.onSupersededFailure?.())]);
      if (recovery?.status === "rejected")
        console.error(
          `daemon build-supersession failure recovery failed: ${recovery.reason instanceof Error ? recovery.reason.message : String(recovery.reason)}`,
        );
    })());
  // Shutdown used to close the socket first and release the pid file and the singleton lock after the
  // Git follower drain, so for the whole length of that drain the endpoint said "gone" while the pid file and
  // the lock said "here". Three observers each guessed differently in that gap. Admission is now this
  // flag rather than a closed socket, so the endpoint stays bound and answers `daemon_stopping` until
  // the drain finishes. A resident supersession may retain the outgoing pid until process exit;
  // the singleton remains the authority for claiming the released socket.
  const stop = (outcome: "stop_requested" | "build_superseded" = "stop_requested"): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopping = true;
    diagnostics?.state("stopping");
    lifecycle.record({ event: "process_stopping", outcome });
    clearTimeout(fleetDrainDeadline);
    clearInterval(buildDrainRecheck);
    stopPromise = (async () => {
      let drainFailed = false,
        deadlineExpired = false;
      const shutdownDeadlineMs = input.shutdownDeadlineMs ?? daemonRuntimePolicy.defaultValue.daemon.shutdownDeadlineMs;
      const deadline = setTimeout(async () => {
        deadlineExpired = true;
        lifecycle.record({
          event: "process_exit",
          outcome: "shutdown_deadline_exceeded",
          reason: outcome,
          durationMs: shutdownDeadlineMs,
          error: JSON.stringify({ ...buildDrainStatus(), activeResources: process.getActiveResourcesInfo() }),
        });
        if (outcome === "build_superseded") {
          // Keep the writer claim until actual exit, even if the drain completes while the
          // existing pipe-gated successor is being prepared. A late rejection shares that recovery.
          drainFailed = true;
          await notifySupersessionFailure();
        }
        (input.shutdownDeadlineExceeded ?? (() => process.exit(1)))();
      }, shutdownDeadlineMs);
      deadline.unref();
      // Only the drain belongs in `try`; everything below it is teardown and the invariant above is
      // unconditional. These used to sit after the awaits, so any rejection on the way down — most
      // easily a long migration replay failing inside RepoCell.close — left the socket bound, the pid
      // file present and the lock held by a process that was already gone, and the next daemon could
      // never claim it. Each teardown step is also individually guarded, because one of them failing
      // must not strand the ones after it: a half-released daemon is the state this whole comment
      // exists to prevent.
      try {
        // RepoCell.close drains each Git follower before the daemon advertises its terminal boundary.
        await observation.withDaemonObservation(diagnostics!.observer, () =>
          observation.observeDaemonOperation({ method: "daemon.close", actor: "daemon", phase: "host.close" }, () =>
            host!.close(),
          ),
        );
      } catch (error) {
        drainFailed = true;
        if (outcome === "build_superseded")
          console.error(
            `daemon build-supersession drain failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        throw error;
      } finally {
        if (!deadlineExpired) lifecycle.record({ event: "process_exit", outcome });
        memorySampler?.close();
        await settleTeardownStep(() => metricsServer?.close() ?? Promise.resolve());
        await settleTeardownStep(() => transport!.stop());
        await settleTeardownStep(() => connLog.settle());
        await settleTeardownStep(() => requestLog?.settle() ?? Promise.resolve());
        await settleTeardownStep(() => diagnostics!.close());
        // Release the singleton lock before removing the pid file so observers that treat
        // pid-file absence as "stopped" never see a still-held singleton lock, and only unlink
        // the pid file if it still names this process.
        if (!(drainFailed && outcome === "build_superseded" && input.retainPidUntilExit === true)) singleton.release();
        // A resident being superseded keeps its pid until it really exits, so force-stop can find
        // it after the socket closes. Its exit hook removes only its own pid; a successor may replace it.
        if (outcome !== "build_superseded" || input.retainPidUntilExit !== true)
          await settleTeardownStep(async () => {
            if (readLockPid(pidPath) === process.pid)
              /* @gate-identity state-store/runtime-instance.daemon-pid */ rmSync(pidPath, { force: true });
          });
        if (drainFailed && outcome === "build_superseded") await notifySupersessionFailure();
        clearTimeout(deadline);
      }
      // Only the supersession outcome restarts itself: an operator stop means stop, and the
      // stopped marker the CLI wrote for it blocks autostart until the operator says otherwise.
      if (outcome === "build_superseded" && !drainFailed) {
        try {
          await input.onSupersededExit?.();
        } catch (error) {
          console.error(
            `daemon build-supersession successor failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          await notifySupersessionFailure();
          throw error;
        }
      }
    })();
    return stopPromise;
  };
  const requestDrainCheck = (): void => {
    if (input.buildSupersessionEnabled === false || !buildSupersessionObserved || drainCheckScheduled || stopPromise)
      return;
    drainCheckScheduled = true;
    setImmediate(() => {
      drainCheckScheduled = false;
      if (stopPromise) return;
      if (!canSupersedeBuild()) {
        buildSupersessionObserved = false;
        clearInterval(buildDrainRecheck);
        clearTimeout(fleetDrainDeadline);
        fleetDrainExpired = false;
        diagnostics?.state("running");
        return;
      }
      if (activeRequests > 0) return;
      const drain = buildDrainStatus();
      // Live runtime sessions are deliberately absent: workers run detached and the next daemon
      // re-adopts them by pid, so waiting for them would only keep superseded code resident.
      if (drain.pendingWrites > 0 || drain.attachingRepositories > 0) return;
      if (!fleetDrainExpired && host!.pendingFleetDeliveries() > 0) return;
      void stop("build_superseded").catch((error: unknown) => {
        console.error(
          `daemon build-supersession stop failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    });
  };
  const recordLifecycle: DaemonLifecycleRecorder = (entry: DaemonLifecycleEntry): void => {
    lifecycle.record(entry);
    if (entry.event === "runtime_spawn" && entry.runtimeSessionId && entry.pid !== undefined)
      runtimeProcessPids.set(entry.runtimeSessionId, entry.pid);
    if (entry.event === "runtime_exit" && entry.runtimeSessionId) runtimeProcessPids.delete(entry.runtimeSessionId);
    if (entry.event === "runtime_exit" || entry.event === "attachments_settled") requestDrainCheck();
  };
  try {
    // Loading the server graph is part of startup, not a prerequisite for reporting it. The
    // singleton already owns this generation, so the existing process_start covers cold imports.
    const [
      { requireExecutionRequestScope },
      { authenticateRuntimeExecutionPrincipal, executionCredentialRejected },
      { openDaemonHost },
      { createJsonRpcProtocolServer },
      { openDaemonRequestLog },
      { inspectRuntimeExecutionPrincipal },
      { openDaemonDiagnostics },
      operations,
    ] = await Promise.all([
      import("./runtime-execution-scope.ts"),
      import("./runtime-execution-credential.ts"),
      import("./daemon-host.ts"),
      import("./protocol/json-rpc-server.ts"),
      import("./request-log.ts"),
      import("./runtime-execution-principal-store.ts"),
      import("./daemon-diagnostics.ts"),
      import("./daemon-operation.ts"),
    ]);
    observation = operations;
    diagnostics = await openDaemonDiagnostics({
      ...input,
      endpoint,
      writeQueues: () => host?.writeQueues() ?? [],
    });
    const authenticateExecutionPrincipal = (credential: string) =>
      authenticateRuntimeExecutionPrincipal(() => host!.sessionCenter(), credential);
    host = await observation.withDaemonObservation(diagnostics.observer, () =>
      openDaemonHost({
        ...input,
        buildObserver,
        runtimeAuthWarmup: input.runtimeAuthWarmup ?? !process.env.NODE_TEST_CONTEXT,
        endpoint,
        authenticateExecutionPrincipal,
        recordLifecycle,
        onRepoStatusChange: requestDrainCheck,
        buildDraining,
        recordTraffic,
        ...(metricsExposed
          ? {
              metricsEnabled: true,
              onFleetRequestStarted: () => {
                activeFleetRequests += 1;
              },
              onFleetRequestSettled: () => {
                activeFleetRequests = Math.max(0, activeFleetRequests - 1);
              },
            }
          : {}),
      }),
    );
    // One sink for the daemon; the protocol server is created per connection and reports into it.
    requestLog = openDaemonRequestLog({
      resolveRootDir: (repoId) => host!.status().repos.find((repo) => repo.repoId === repoId)?.rootDir,
    });
    transport = createUnixSocketTransportServer({
      daemonId: input.daemonId,
      socketPath: endpoint,
      adjustFrameArrival: (observedAtMs) => diagnostics?.frameArrivalAt(observedAtMs) ?? observedAtMs,
      createProtocolServer: (authContext, emit, connectionId, signal) =>
        createJsonRpcProtocolServer({
          host: host!,
          operationObserver: diagnostics!.observer,
          build,
          buildObserver,
          authContext: { ...authContext, connectionSignal: signal },
          executionPrincipal: async (credential, method, params) => {
            const repoId =
              typeof params.repo === "object" && params.repo !== null && "repoId" in params.repo
                ? String(params.repo.repoId)
                : undefined;
            // The registry is the authority for repository mode during startup. The host
            // status projection can still be warming after a daemon restart, but an edge
            // execution credential must be resolved locally before any center lookup.
            const edgeRepo = readDaemonRegistry({ userRoot: input.userRoot }).repos.find(
              (repo) =>
                repo.repoId === repoId &&
                repo.state === "enabled" &&
                repo.mode === "remote-edge" &&
                repo.canonicalRoot !== null,
            );
            const edgeRoot = edgeRepo?.canonicalRoot;
            let principal;
            if (edgeRoot) {
              const inspected = inspectRuntimeExecutionPrincipal(edgeRoot, credential);
              if (inspected.kind === "expired")
                throw new EdgeAuthorizationDeniedError(
                  executionCredentialRejected("expired", {
                    expiresAt: inspected.principal.expiresAt,
                    dispatchId: inspected.principal.dispatchId,
                    role: inspected.principal.role,
                  }).message,
                );
              if (inspected.kind !== "valid")
                throw new EdgeAuthorizationDeniedError(
                  "Execution credential is unknown or missing from local dispatch streams on this edge runtime; check the dispatch or ask the owner to re-dispatch.",
                );
              principal = inspected.principal;
            } else {
              principal = await authenticateExecutionPrincipal(credential);
            }
            requireExecutionRequestScope(principal, method, params);
            return principal;
          },
          sessionIndependentRead: (method, params) => {
            if (
              ![
                "repo.agentRuntime.overview",
                "repo.agentRuntime.sessions.read",
                "repo.agentRuntime.sessions.await",
              ].includes(method)
            )
              return false;
            const repoId =
              typeof params.repo === "object" && params.repo !== null && "repoId" in params.repo
                ? String(params.repo.repoId)
                : undefined;
            return host!.status().repos.some((repo) => repo.repoId === repoId && repo.mode === "remote-edge");
          },
          sessionPrincipal: (method, params) =>
            host!.sessionPrincipal(
              {
                transportKind: authContext.transportKind,
                ...(authContext.unixSocketOwnerBoundary
                  ? { unixSocketOwnerBoundary: authContext.unixSocketOwnerBoundary }
                  : {}),
              },
              method,
              params,
            ),
          emit,
          connectionId: connLog.connectionOpened(connectionId, authContext.transportKind),
          recordRequest: requestLog!.record,
          recordTraffic,
          buildDrainStatus,
          buildDraining,
          reportInactiveBuildDrift: () => input.buildSupersessionEnabled === false && !hasRemoteEdge(),
          stopping: () => stopping,
          onRequestStarted: () => {
            activeRequests += 1;
          },
          onBuildDriftObserved: () => {
            if (buildSupersessionObserved || !canSupersedeBuild()) return;
            buildSupersessionObserved = true;
            diagnostics!.state("draining");
            // A parked read can be the first request to observe drift and never settle. Start
            // checking here, and keep checking while work drains even if no more RPCs complete.
            // This only rechecks the existing gates; elapsed time never cancels a write or attach.
            buildDrainRecheck = setInterval(requestDrainCheck, daemonRuntimePolicy.defaultValue.daemon.drainRecheckMs);
            buildDrainRecheck.unref();
            requestDrainCheck();
            // Admitted deliveries already have a 30-minute total deadline. Preparation can
            // stall before that deadline starts, so build drain uses the same bound.
            fleetDrainDeadline = setTimeout(() => {
              fleetDrainExpired = true;
              requestDrainCheck();
            }, input.fleetDrainDeadlineMs ?? daemonRuntimePolicy.defaultValue.daemon.fleetDrainDeadlineMs);
            fleetDrainDeadline.unref();
          },
          onRequestSettled: () => {
            activeRequests = Math.max(0, activeRequests - 1);
            requestDrainCheck();
          },
          requestShutdown:
            input.requestShutdown ??
            (() => {
              void stop();
            }),
        }),
      onConnectionClosed: (connection) => connLog.connectionClosed(connection.connectionId),
    });
    await observation.withDaemonObservation(diagnostics.observer, () => transport!.start());
    socketBound = true;
    if (metricsConfig !== null) {
      if (metricsExposed) memorySampler = createBoundedMemorySampler();
      metricsServer = await startDaemonMetricsServer({
        config: metricsConfig,
        daemonId: input.daemonId,
        collectSnapshot: () => {
          const memory = memorySampler!.read();
          const observed = host!.observabilitySnapshot();
          return {
            daemonId: input.daemonId,
            version: packageVersion,
            commit: build.commit ?? "unknown",
            uptimeSeconds: Number(process.hrtime.bigint() - startedMonotonicNs) / 1e9,
            processResidentMemoryBytes: memory.rss,
            processHeapUsedBytes: memory.heapUsed,
            activeRuntimeSessions: runtimeProcessPids.size,
            rpc: rpcMetrics.snapshot(activeRequests + activeFleetRequests),
            fleet: observed.fleet,
            repos: observed.repos,
            repoAggregates: observed.repoAggregates,
            reposPresorted: true,
          };
        },
        isLive: () => !stopping,
        isReady: () => (stopping ? { ready: false, reasons: ["stopping"] } : host!.probeSnapshot()),
        onError: (error, { pathname }) =>
          lifecycle.record({
            event: "diagnostics",
            service: "metrics-http",
            endpoint: pathname,
            error: error instanceof Error ? error.message : String(error),
          }),
      });
    }
    lifecycle.record({ event: "socket_bound", endpoint });
    diagnostics.state("running");
    if (process.platform === "win32" && !process.env.NODE_TEST_CONTEXT) {
      const enabledRoots = readDaemonRegistry({ userRoot: input.userRoot })
        .repos.filter((repo) => repo.state === "enabled" && repo.canonicalRoot !== null)
        .map((repo, index) => ({ label: `repoRoot[${index}]`, path: repo.canonicalRoot! }));
      void probeWindowsDefenderExclusions({
        userRoot: input.userRoot,
        additionalPaths: enabledRoots,
      })
        .then((report) => {
          if (stopping) return;
          const advisory = formatWindowsDefenderAdvisory(report);
          if (!advisory) return;
          lifecycle.record({
            event: "diagnostics",
            service: "windows-defender-preflight",
            outcome: report.status,
            reason: advisory,
          });
        })
        .catch(consumeKnownError);
    }
    observation.withDaemonObservation(diagnostics.observer, () => host!.startAttachments());
  } catch (error) {
    clearInterval(buildDrainRecheck);
    clearTimeout(fleetDrainDeadline);
    lifecycle.record({
      event: "process_exit",
      outcome: "startup_failed",
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
    // A failed startup releases the same three keys in the same order a drained shutdown does, so a
    // bound endpoint never outlives the pid file that names its owner.
    memorySampler?.close();
    if (metricsServer) await settleTeardownStep(() => metricsServer!.close());
    if (socketBound) await transport!.stop();
    await connLog.settle();
    await host?.close();
    await diagnostics?.close();
    singleton.release();
    if (readLockPid(pidPath) === process.pid)
      /* @gate-identity state-store/runtime-instance.daemon-pid */ rmSync(pidPath, { force: true });
    throw error;
  }
  return {
    endpoint,
    ...(metricsServer && metricsExposed ? { metricsEndpoint: metricsServer.endpoint } : {}),
    ...(metricsServer ? { probeEndpoint: new URL("/readyz", metricsServer.endpoint).href } : {}),
    stop,
  };
}

class EdgeAuthorizationDeniedError extends Error {
  readonly code = "authorization_denied" as const;
}

export { daemonPidPath, readDaemonPid } from "./daemon-singleton.ts";
