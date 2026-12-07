import { preflightNodeReviewDispatch } from "@harness-anything/application/internal/commands/node-review-dispatch-preflight.ts";
import {
  reviewDispatchDiagnostic,
  withReviewDispatchFailures,
} from "@harness-anything/application/internal/queries/review-dispatch-failure-read.ts";
import { assertFleetEdgeRepositoryGit } from "../fleet-edge-git-preflight.ts";
import { parseNodeAutoDispatchSnapshot } from "../node-auto-dispatch.ts";
import { runtimeErrorCode, runtimeErrorMessage, runtimeSpawnError } from "../../runtime-engine/runtime-spawn-errors.ts";
import { getExecutableEntityAction, readDaemonRegistry, type IdentitySessionPort } from "@harness-anything/kernel";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { readFileSync } from "node:fs";
import type { FleetRuntimeInstanceSummary } from "./command-protocol.ts";
import type { FleetPeerOptions } from "./peer.ts";
import { unregisterFleetNodeClient } from "./peer.ts";
import { text } from "../access-admin-utils.ts";
import type { JsonObject } from "../protocol/json-rpc-types.ts";
import type { DaemonAuthenticationContext } from "../transport/auth-context.ts";
import { fleetEdgeConfigDir, readFleetEdgeConfig } from "../client/fleet-edge-config.ts";
import { daemonUserRoot } from "../client/local-daemon-target.ts";
import { localDefaultBinding, resolveBoundAccessToken } from "../daemon-host-binding.ts";
import { executionCredentialRejected } from "../runtime-execution-credential.ts";
import type { RepoTaskAction } from "../repo-cell-types.ts";
import type { FleetEdgeRuntimeRequest } from "../fleet-edge-runtime.ts";
import { FleetEdgeTaskError, runFleetEdgeTask } from "../fleet-edge-task.ts";
import { readFleetOperationalClient, readFleetRepositoryMetadataClient, raceLifetime } from "../fleet-edge-write.ts";
import type { CenterMovedDetails } from "@harness-anything/storage";
import { isUnreachableCenterError } from "../../fleet-sync/fleet/replica-retry.ts";
import { forwardingIntentIssue, type ForwardingIntent } from "./forwarding-intent.ts";
import { resolveDecisionReviewAction } from "../repo-cell-action-parse.ts";

const forwardedRuntimeAuthContext = new AsyncLocalStorage<DaemonAuthenticationContext>();

/** Returns the caller authentication context active for the current forwarded runtime call. */
export function currentForwardedRuntimeAuth(): DaemonAuthenticationContext | undefined {
  return forwardedRuntimeAuthContext.getStore();
}

export type RuntimeForwardingRequest = {
  readonly repoId: string;
  readonly requiredNodeId?: string;
  readonly method: FleetEdgeRuntimeRequest["payload"]["method"];
  readonly action: JsonObject;
  readonly operation?: "run" | "reconcile";
  readonly decorate?: (
    payload: FleetEdgeRuntimeRequest["payload"],
    receipt: JsonObject,
  ) => JsonObject | Promise<JsonObject>;
  readonly auth: DaemonAuthenticationContext;
};

export interface FleetCenterRecoveryHooks {
  readonly onCenterMoved: (repoId: string, centerMoved: CenterMovedDetails) => Promise<boolean>;
  readonly onCenterUnreachable: (repoId: string, error: unknown) => Promise<boolean>;
}

export async function forward(input: {
  readonly userRoot?: string;
  readonly repoId: string;
  readonly intent: ForwardingIntent;
  readonly auth: DaemonAuthenticationContext;
  readonly oidc: IdentitySessionPort;
  /** Daemon-close lifetime; combined with the request connection lifetime and carried into retries. */
  readonly signal?: AbortSignal;
  readonly runtimeInstances?: () => readonly FleetRuntimeInstanceSummary[];
  readonly recovery?: FleetCenterRecoveryHooks;
  readonly runRuntime: (
    payload: JsonObject,
    auth: DaemonAuthenticationContext,
    operation?: "run" | "reconcile",
  ) => Promise<Record<string, unknown>>;
}): Promise<Record<string, unknown> | null> {
  if (input.intent.kind === "command") {
    const issue = forwardingIntentIssue(input.intent);
    if (issue) throw new FleetEdgeTaskError("invalid_field", issue);
  }
  let recoveredUnreachable = false;
  let attemptedTarget: { readonly host: string; readonly port: number } | null = null;
  while (true) {
    try {
      const edge = registeredRemoteEdge(input.userRoot, input.repoId);
      if (!edge) return null;
      if (input.auth.transportKind !== "unix-socket" || input.auth.nodePrincipal)
        throw new FleetEdgeTaskError("local_transport_required", "Local session transport required.");
      const requiredNodeId =
          input.intent.kind === "command"
            ? input.intent.executionContext.requiredNodeId
            : input.intent.kind === "runtime"
              ? input.intent.inputs.requiredNodeId
              : undefined,
        config = runtimeLocation(edge, input.repoId, requiredNodeId);
      if (!config) invalidRuntimeLocation();
      attemptedTarget = { host: config.host, port: config.port };
      const { workspaceRoot } = config;
      const signal =
          input.signal && input.auth.connectionSignal
            ? AbortSignal.any([input.signal, input.auth.connectionSignal])
            : (input.signal ?? input.auth.connectionSignal),
        runtimeAuth = signal ? { ...input.auth, connectionSignal: signal } : input.auth;
      const readAccessToken = async (rejectedAccessToken?: string) =>
        resolveBoundAccessToken(await bindPersonSession(input, workspaceRoot, rejectedAccessToken));
      signal?.throwIfAborted();
      if (input.intent.kind === "node-unregister") {
        const bound = await bindPersonSession(input, workspaceRoot);
        if (bound.sessionUnavailable) throw bound.sessionUnavailable;
        const { writePeer } = runtimeForwardingContext(config, readAccessToken);
        return await raceLifetime(
          unregisterFleetNodeClient(
            { ...writePeer, signal },
            {
              ...input.intent.inputs,
              nodeId: text(input.intent.inputs.nodeId, "nodeId"),
            },
          ),
          signal,
        );
      }
      if (input.intent.kind === "operational-read") {
        const bound = await bindPersonSession(input, workspaceRoot);
        if (bound.sessionUnavailable) throw bound.sessionUnavailable;
        const { runtimeReadPeer } = runtimeForwardingContext(config, readAccessToken);
        return await raceLifetime(
          readFleetOperationalClient({
            ...runtimeReadPeer,
            method: input.intent.method,
            payload: input.intent.inputs,
            connectionSignal: signal,
          }),
          signal,
        );
      }
      if (input.intent.kind === "runtime") {
        const payload = { ...config, method: input.intent.method, action: input.intent.inputs.action },
          operation = input.intent.inputs.operation,
          receipt = (await raceLifetime(
            forwardedRuntimeAuthContext.run(runtimeAuth, () =>
              input.runRuntime(payload as unknown as JsonObject, runtimeAuth, operation),
            ),
            signal,
          )) as JsonObject;
        return receipt;
      }
      const action = input.intent.inputs as RepoTaskAction;
      const scheduleAction = getExecutableEntityAction(action.kind)?.target.kind === "schedule";
      if (scheduleAction) {
        if (input.auth.executionPrincipal || input.auth.executionCredential) throw executionCredentialRejected();
        const bound = await bindPersonSession(input, workspaceRoot);
        if (bound.sessionUnavailable) throw bound.sessionUnavailable;
        const {
          kind: _kind,
          executor: _executor,
          wait: _wait,
          noStream: _noStream,
          detach: _detach,
          ...runtimeAction
        } = action;
        return await raceLifetime(
          input.runRuntime(
            {
              ...config,
              method: "repo.schedule.run",
              action: { ...runtimeAction, kind: action.kind } as JsonObject,
            },
            { ...bound, ...(signal ? { connectionSignal: signal } : {}) },
          ),
          signal,
        );
      }
      if (action.kind === "decision-dispatch-review") {
        if (input.auth.executionPrincipal && !input.auth.executionCredential) throw executionCredentialRejected();
        if (input.auth.executionPrincipal && input.auth.executionPrincipal.role !== "session")
          throw executionCredentialRejected("self-approval");
        const bound = await bindPersonSession(input, workspaceRoot);
        if (bound.sessionUnavailable) throw bound.sessionUnavailable;
        if (
          input.auth.executionPrincipal &&
          input.auth.executionPrincipal.personId !== localDefaultBinding(bound).actor.principal.personId
        )
          throw executionCredentialRejected();
        const {
          kind: _kind,
          executor: _executor,
          wait: _wait,
          noStream: _noStream,
          detach: _detach,
          createMode: _createMode,
          verb: _verb,
          commandType: _commandType,
          planSource: _planSource,
          ...runtimeAction
        } = action;
        const forwardedAuth = {
          ...bound,
          ...(input.auth.executionPrincipal ? { executionPrincipal: input.auth.executionPrincipal } : {}),
          ...(input.auth.executionCredential ? { executionCredential: input.auth.executionCredential } : {}),
          ...(signal ? { connectionSignal: signal } : {}),
        };
        return await raceLifetime(
          forwardedRuntimeAuthContext.run(forwardedAuth, () =>
            input.runRuntime(
              {
                ...config,
                method: "repo.decision.dispatchReview",
                action: { ...runtimeAction, kind: action.kind } as JsonObject,
              },
              forwardedAuth,
            ),
          ),
          signal,
        );
      }
      if (input.auth.executionPrincipal && !input.auth.executionCredential) throw executionCredentialRejected();
      const {
        executor: _executor,
        createMode: _createMode,
        verb: _verb,
        commandType: _commandType,
        planSource: _planSource,
        ...wireAction
      } = action;
      const bound = await bindPersonSession(input, workspaceRoot);
      if (bound.sessionUnavailable) throw bound.sessionUnavailable;
      const personId = input.auth.executionPrincipal?.personId ?? localDefaultBinding(bound).actor.principal.personId;
      if (input.auth.executionPrincipal && personId !== localDefaultBinding(bound).actor.principal.personId)
        throw executionCredentialRejected();
      const forwardedAction = (() => {
        if (wireAction.kind === "decision-review" && typeof wireAction.fromFile === "string") {
          const { fromFile: _droppedFromFile, ...expanded } = resolveDecisionReviewAction(
            workspaceRoot,
            wireAction as RepoTaskAction,
          );
          return expanded;
        }
        return wireAction;
      })();
      const receipt = await runFleetEdgeTask(
        {
          ...(signal ? { signal } : {}),
          ...(input.recovery ? { rethrowCenterRecovery: true } : {}),
          ...(input.recovery && !recoveredUnreachable ? { failFastOnUnreachable: true } : {}),
          ...(input.runtimeInstances === undefined ? {} : { runtimeInstances: input.runtimeInstances() }),
          payload: {
            ...config,
            principalId: personId,
            ...(input.auth.executionCredential ? { executionCredential: input.auth.executionCredential } : {}),
            action: forwardedAction as never,
          },
        },
        readAccessToken,
        "domain",
      );
      if (
        action.kind === "task-escalate" &&
        input.auth.executionPrincipal &&
        (receipt.outcome === "applied" || receipt.outcome === "no_changes")
      ) {
        const edgeCancellation = await input.runRuntime(
          {
            ...config,
            method: "repo.agentRuntime.cancel",
            action: {
              runtimeSessionId: input.auth.executionPrincipal.runtimeSessionId,
              escalation: true,
            },
          },
          runtimeAuth,
        );
        return { ...receipt, edgeCancellation };
      }
      if (
        ["task-submit", "task-dispatch-review"].includes(action.kind) &&
        ["applied", "no_changes", "pending"].includes(String(receipt.outcome))
      ) {
        const { runtimeReadPeer } = runtimeForwardingContext(config, readAccessToken);
        return await observeForwardedReviewReadiness({
          receipt,
          config,
          principalId: personId,
          readAccessToken,
          peer: { ...runtimeReadPeer, signal },
          taskIds: action.kind === "task-submit" ? [String(action.taskId)] : (action.taskIds as readonly string[]),
        });
      }
      return receipt;
    } catch (error) {
      if (!input.recovery || input.signal?.aborted) throw error;
      const centerMoved =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "CENTER_MOVED" &&
        "centerMoved" in error
          ? ((error as { readonly centerMoved?: CenterMovedDetails }).centerMoved ?? null)
          : null;
      if (centerMoved && !recoveredUnreachable) {
        recoveredUnreachable = true;
        if (await input.recovery.onCenterMoved(input.repoId, centerMoved)) continue;
        const refreshed = registeredRemoteEdge(input.userRoot, input.repoId)?.config;
        if (
          refreshed &&
          attemptedTarget &&
          (refreshed.host !== attemptedTarget.host || refreshed.port !== attemptedTarget.port)
        ) {
          continue;
        }
        throw error;
      }
      if (isUnreachableCenterError(error) && !recoveredUnreachable) {
        recoveredUnreachable = true;
        await input.recovery.onCenterUnreachable(input.repoId, error);
        continue;
      }
      throw error;
    }
  }
}

export function resolveRuntimeLocation(userRoot: string | undefined, repoId: string, requiredNodeId?: string) {
  const edge = registeredRemoteEdge(userRoot, repoId);
  return edge ? (runtimeLocation(edge, repoId, requiredNodeId) ?? invalidRuntimeLocation()) : invalidRuntimeLocation();
}

function runtimeLocation(
  edge: NonNullable<ReturnType<typeof registeredRemoteEdge>>,
  repoId: string,
  requiredNodeId?: string,
) {
  const { config } = edge;
  if (!config || config.repoId !== repoId || (requiredNodeId !== undefined && config.nodeId !== requiredNodeId))
    return null;
  const workspaceRoot = edge.workspaceRoot;
  return {
    ...config,
    workspaceRoot,
    caPath: path.isAbsolute(config.caPath)
      ? config.caPath
      : path.resolve(fleetEdgeConfigDir(edge.userRoot, repoId), config.caPath),
    viewRoot: path.resolve(workspaceRoot, config.viewRoot),
  };
}

function invalidRuntimeLocation(): never {
  throw new FleetEdgeTaskError("fleet_edge_config_invalid", "The registered remote-edge configuration is unavailable.");
}

export function runtimeForwardingContext(
  request: Omit<FleetEdgeRuntimeRequest["payload"], "method" | "action">,
  readAccessToken: (rejectedAccessToken?: string) => Promise<string | undefined>,
) {
  const centerWriteWaitMs = request.waitTimeoutMs ?? 30_000,
    peer: FleetPeerOptions = {
      hostname: request.host,
      port: request.port,
      ca: readFileSync(request.caPath, "utf8"),
      servername: request.servername,
      ...(request.spkiSha256 ? { spkiSha256: request.spkiSha256 } : {}),
      ...(request.spkiPinOnly ? { spkiPinOnly: true } : {}),
      nodeId: request.nodeId,
      credential: request.credential,
      repoId: request.repoId,
      readAccessToken,
    };
  return {
    request,
    centerWriteWaitMs,
    runtimeReadPeer: { ...peer, timeoutMs: request.waitTimeoutMs ?? 5_000 },
    writePeer: { ...peer, timeoutMs: centerWriteWaitMs + 10_000 },
  };
}

function registeredRemoteEdge(userRoot: string | undefined, repoId: string) {
  const effectiveUserRoot = userRoot ?? daemonUserRoot(),
    repo = readDaemonRegistry({ userRoot: effectiveUserRoot }).repos.find(
      (candidate) => candidate.repoId === repoId && candidate.state === "enabled" && candidate.mode === "remote-edge",
    );
  return repo?.canonicalRoot
    ? {
        userRoot: effectiveUserRoot,
        workspaceRoot: repo.canonicalRoot,
        config: readFleetEdgeConfig(effectiveUserRoot, repoId, repo.canonicalRoot),
      }
    : null;
}

async function bindPersonSession(
  input: { readonly auth: DaemonAuthenticationContext; readonly oidc: IdentitySessionPort },
  workspaceRoot: string,
  rejectedAccessToken?: string,
) {
  if ((input.auth.oidcPrincipal || input.auth.sessionUnavailable) && rejectedAccessToken === undefined)
    return input.auth;
  return input.oidc.bind(input.auth, workspaceRoot, undefined, rejectedAccessToken);
}

/** Physical readiness observation uses exactly the metadata and Git validator used by runtime spawn. */
async function observeForwardedReviewReadiness(input: {
  readonly receipt: Record<string, unknown>;
  readonly taskIds: readonly string[];
  readonly config: Omit<FleetEdgeRuntimeRequest["payload"], "method" | "action">;
  readonly principalId: string;
  readonly peer: FleetPeerOptions;
  readonly readAccessToken: () => Promise<string | undefined>;
}): Promise<Record<string, unknown>> {
  const diagnostic = (error: unknown) =>
      reviewDispatchDiagnostic({
        code: runtimeErrorCode(error),
        message: `Node ${input.config.nodeId}: ${runtimeErrorMessage(error)}`,
      }),
    taskIds = new Set(input.taskIds);
  let candidates;
  try {
    candidates = parseNodeAutoDispatchSnapshot(
      await readFleetOperationalClient({
        ...input.peer,
        method: "repo.tasks.autoDispatchCandidates",
        payload: {},
      }),
    ).candidates.filter(
      (row) => row.kind === "review" && row.requiredNodeId === input.config.nodeId && taskIds.has(row.taskId),
    );
  } catch (error) {
    const failure = diagnostic(error);
    return {
      ...input.receipt,
      reviewDispatchError: failure,
      warnings: [
        ...(Array.isArray(input.receipt.warnings) ? input.receipt.warnings : []),
        `Review dispatch readiness could not be checked: ${failure.code}; ${failure.message}`,
      ],
    };
  }
  const observed = await preflightNodeReviewDispatch({
    candidates,
    diagnostic,
    now: () => new Date().toISOString(),
    preflight: async () =>
      assertFleetEdgeRepositoryGit({
        rootDir: input.config.workspaceRoot,
        center: await readFleetRepositoryMetadataClient({ ...input.peer, includeGitMetadata: true }),
        operation: "runtime dispatch",
      }),
    writeFailure: async (candidate, failure) => {
      const receipt = await runFleetEdgeTask(
        {
          payload: {
            ...input.config,
            principalId: input.principalId,
            action: {
              kind: "task-amend",
              taskId: candidate.taskId,
              patches: [{ field: "reviewDispatchFailure", value: JSON.stringify(failure) }],
            },
          },
        },
        input.readAccessToken,
        "domain",
      );
      if (!["applied", "no_changes"].includes(String(receipt.outcome)))
        throw runtimeSpawnError(
          typeof receipt.code === "string" ? receipt.code : "review_dispatch_state_rejected",
          String(receipt.rejectionExplanation ?? receipt.summary ?? receipt.code),
        );
    },
  });
  const receipt = withReviewDispatchFailures(input.receipt, observed.failures);
  return observed.publicationWarnings.length === 0
    ? receipt
    : {
        ...receipt,
        warnings: [...(Array.isArray(receipt.warnings) ? receipt.warnings : []), ...observed.publicationWarnings],
      };
}
