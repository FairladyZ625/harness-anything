import {
  issueRuntimeExecutionCredential,
  runtimeExecutionLifetimeMs,
  type RuntimeExecutionPrincipal,
} from "./runtime-execution-credential.ts";
import type { PreparedRuntimeLaunch } from "./agent-runtime-instances.ts";
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { RuntimeDaemonRoute, RuntimeCallbackRelay, TrustedScheduleRuntime } from "./runtime-spawn-types.ts";
import type {
  AgentRuntimeEventV1,
  CanonicalEventStore,
  DispatchLifecycleView,
  SessionIdentity,
} from "@harness-anything/kernel";
import type { DispatchTerminalOutcome } from "./dispatch-stream.ts";
import type { FallbackSettlement } from "./runtime-spawn-fallback.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import type { RuntimeAttemptOutcome } from "./runtime-fallback-contract.ts";
import type { RuntimeSpawnerInput } from "./runtime-spawn-types.ts";
import type { ActiveRuntime, RuntimeBinding, RuntimeAttemptTerminal } from "./runtime-spawn-types.ts";
import type { launchExitNotification } from "./runtime-spawn-process.ts";
import type { requiredRuntimeProjection, requiredRuntimeStore } from "./runtime-spawn-process.ts";
import { runtimeSpawnError } from "../runtime-engine/runtime-spawn-errors.ts";
import type { parseProviderFrame } from "./runtime-spawn-provider-frames.ts";
import type { isStructuredSuccessResult } from "./runtime-spawn-provider-frames.ts";

type RuntimeEventMap = {
  [Event in AgentRuntimeEventV1 as Event["type"]]: Event;
};

export type RuntimeEventType = keyof RuntimeEventMap;
export type RuntimeEventOf<T extends RuntimeEventType> = RuntimeEventMap[T];

export function runtimeEventHasType<T extends RuntimeEventType>(
  event: AgentRuntimeEventV1,
  type: T,
): event is RuntimeEventOf<T> {
  return event.type === type;
}

export async function prepareTaskWorkerGitEnvironment(
  _input: RuntimeSpawnerInput,
  _instanceId: string,
): Promise<NodeJS.ProcessEnv | undefined> {
  return undefined;
}

export interface RuntimeEventPublication<T extends RuntimeEventType> {
  readonly event?: RuntimeEventOf<T>;
  readonly publication?: ReturnType<CanonicalEventStore["append"]>;
  readonly receipt?: JsonObject;
}

export interface RuntimeTerminalReplay {
  readonly terminal: DispatchTerminalOutcome;
  readonly attempt: Pick<ActiveRuntime, "runtimeSessionId" | "dispatchId" | "schedule" | "binding">;
  readonly previous: DispatchLifecycleView;
  readonly opId: string;
}

/** Closed composition contract shared by the runtime spawner's extracted helpers. */
export interface RuntimeSpawnerContext {
  readonly dispatchState?: import("@harness-anything/kernel/internal/domain/runtime-instance-scheduling.ts").RuntimeInstanceDispatchState;
  readonly closed?: () => boolean;
  readonly closeSignal?: AbortSignal;
  readonly input: RuntimeSpawnerInput;
  readonly requiredRuntimeStore: typeof requiredRuntimeStore;
  readonly requiredRuntimeProjection: typeof requiredRuntimeProjection;
  readonly runtimeSpawnError: typeof runtimeSpawnError;
  readonly consumeChunk: (active: ActiveRuntime, chunk: string, flush: boolean, persisted?: boolean) => Promise<void>;
  readonly consumeLine: (
    active: ActiveRuntime,
    line: string,
    persisted?: boolean,
    publishSignals?: boolean,
  ) => Promise<void>;
  readonly markProtocolError: (active: ActiveRuntime) => void;
  readonly parseProviderFrame: typeof parseProviderFrame;
  readonly bindProvider: (active: ActiveRuntime, identity: SessionIdentity) => Promise<void>;
  readonly isStructuredSuccessResult: typeof isStructuredSuccessResult;
  readonly processes: Map<string, ActiveRuntime>;
  /** The existing model-slot reservation owns an attempt even before its process is registered. */
  readonly ownsModelSlot?: (runtimeSessionId: string) => boolean;
  readonly providerErrorLimit: number;
  readonly publishRuntimeEvent: <T extends RuntimeEventType>(
    type: T,
    payload: RuntimeEventOf<T>["payload"],
    opId: string,
    binding: RuntimeBinding,
    resultBody?: string,
  ) => Promise<RuntimeEventPublication<T>>;
  readonly exiting: Set<string>;
  readonly runtimeResultText: (
    active: ActiveRuntime,
    code: number | null,
    outcome: "succeeded" | "failed" | "unknown" | "cancelled" | "stopped",
  ) => string;
  readonly resultMediaType: "text/plain; charset=utf-8";
  readonly launchExitNotification: typeof launchExitNotification;
  readonly publishExit: (
    active: ActiveRuntime | RuntimeTerminalReplay,
    code: number | null,
    resumePublishedExit?: boolean,
  ) => Promise<void>;
  /** Stops a runtime whose provider-reported consumption passed its frozen token limit and
   * settles the terminal outcome; a no-op once cancellation or settlement owns the runtime. */
  readonly enforceSpendCap: (active: ActiveRuntime) => Promise<void>;
  readonly controlReceipt: (
    opId: string,
    runtimeSessionId: string,
    detail?: string,
    settlementReceipt?: JsonObject,
  ) => JsonObject;
  readonly captureErrorOutput: (active: ActiveRuntime, chunk: string) => void;
  readonly prepareDaemonGitEnvironment: (
    instanceId: string,
    provider?: "github" | "gitlab",
  ) => Promise<NodeJS.ProcessEnv | undefined>;
  readonly settleFallback: (
    active: ActiveRuntime,
    outcome: RuntimeAttemptOutcome,
    terminal: RuntimeAttemptTerminal,
  ) => Promise<FallbackSettlement | void>;
  readonly reconcileFallback: (dispatchId: string) => void | Promise<void>;
  /** Non-blocking wake for the background steer receipt uplink pump (F13). */
  readonly triggerSteerReceiptFlush?: () => void;
  /** Per-task single-flight guard ensuring at most one queued-steer continuation turn per `task:<id>`. */
  readonly queuedSteerInFlight?: Set<string>;
  /** Persistent task-scoped Commander thread controller (task:<taskId> Mailbox Wake Pump + dual TTLs). */
  readonly taskThreads?: import("./task-thread-runtime.ts").TaskThreadRuntimeController;
  /** Spawns a follow-up turn consuming queued Inbox steers at a turn boundary. */
  readonly spawnQueuedSteerTurn?: (
    payload: JsonObject,
    binding: RuntimeBinding,
    options?: {
      readonly recoveryRequested?: boolean;
      readonly preparedWorktree?: import("./task-worktree.ts").TaskWorktreeCheckout | null;
      readonly handoffFromRuntimeSessionId?: string;
    },
  ) => Promise<JsonObject>;
}

function withoutCaseInsensitivePathKeys(env: NodeJS.ProcessEnv): {
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly existingPath: string | undefined;
} {
  const baseEnv: NodeJS.ProcessEnv = {};
  let existingPath: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === "PATH") {
      if (key === "PATH" && value !== undefined) existingPath = value;
      else if (existingPath === undefined && value !== undefined) existingPath = value;
      continue;
    }
    baseEnv[key] = value;
  }
  return { baseEnv, existingPath };
}

/** The runtime environment is the sole delivery point for its short-lived execution secret. */
export async function prepareBoundRuntimeLaunch(args: {
  readonly input: RuntimeSpawnerInput;
  readonly prepared: PreparedRuntimeLaunch;
  readonly daemonRoute?: RuntimeDaemonRoute;
  readonly callbackRelay?: RuntimeCallbackRelay;
  readonly cliBinDir?: string;
  readonly runtimeActor: string;
  readonly taskId: string | null;
  readonly trustedSchedule?: TrustedScheduleRuntime;
  readonly execution?: Omit<RuntimeExecutionPrincipal, "expiresAt">;
}): Promise<PreparedRuntimeLaunch> {
  const { input, prepared, daemonRoute, callbackRelay, taskId, trustedSchedule } = args;
  if (!daemonRoute) return prepared;
  const remote =
    args.execution && input.remote ? input.remote.executionCredential(args.execution.runtimeSessionId) : undefined;
  const expiresAt = remote?.expiresAt ?? new Date(Date.parse(input.now()) + runtimeExecutionLifetimeMs).toISOString(),
    credential =
      remote?.credential ??
      (args.execution && input.authorizationCenter
        ? await issueRuntimeExecutionCredential(await input.authorizationCenter(), { ...args.execution, expiresAt })
        : undefined),
    { baseEnv, existingPath } = withoutCaseInsensitivePathKeys(prepared.env);
  return {
    ...prepared,
    env: {
      ...baseEnv,
      HARNESS_CANONICAL_ROOT: input.rootDir,
      PATH: [
        args.cliBinDir ?? daemonCliBinDirectory(),
        path.join(input.rootDir, "tools", "git-hooks"),
        existingPath ?? process.env.PATH ?? process.env.Path ?? "",
      ]
        .filter(Boolean)
        .join(path.delimiter),
      HARNESS_DAEMON_USER_ROOT: daemonRoute.userRoot,
      HARNESS_DAEMON_ID: daemonRoute.daemonId,
      HARNESS_DAEMON_ENDPOINT: callbackRelay?.path ?? daemonRoute.endpoint,
      HARNESS_DAEMON_RELAY: callbackRelay ? "1" : undefined,
      HARNESS_DAEMON_REMOTE_EDGE: input.remote ? "1" : undefined,
      HARNESS_DAEMON_REPO_ID: input.repoId,
      HARNESS_ACTOR: args.runtimeActor,
      HARNESS_EXECUTION_CREDENTIAL: credential,
      HARNESS_EXECUTION_EXPIRES_AT: credential ? expiresAt : undefined,
      HA_TASK_STARTED_AT_EPOCH_MS: taskId ? String(Date.parse(input.now())) : undefined,
      ...(taskId ? { HARNESS_TASK_BOUND: "1" } : {}),
      ...(trustedSchedule
        ? {
            HARNESS_SCHEDULE_ID: trustedSchedule.scheduleId,
            HARNESS_SCHEDULE_CLAIM_FENCE: trustedSchedule.claimFence,
            HARNESS_SCHEDULE_MODE: trustedSchedule.mode,
          }
        : {}),
    },
  };
}

export function daemonCliBinDirectory(moduleUrl = import.meta.url): string | undefined {
  const modulePath = fileURLToPath(moduleUrl);
  let directory = path.dirname(modulePath);
  while (path.dirname(directory) !== directory) {
    const nodeModules = path.basename(directory) === "node_modules" ? directory : path.join(directory, "node_modules");
    if (existsSync(nodeModules)) {
      const binDirectory = path.join(nodeModules, ".bin");
      return existsSync(path.join(binDirectory, "ha")) ? binDirectory : undefined;
    }
    directory = path.dirname(directory);
  }
  return undefined;
}
