import {
  assertCurrentWriter,
  attachReceiptAcceptance,
  type WriteReceipt,
  type WriteReceiptDraft,
} from "@harness-anything/kernel";
import { commandDescriptorForAction } from "./protocol/daemon-protocol.contract.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import { bindVerifiedExecutorClaim } from "./repo-cell-authorization.ts";
import {
  currentAuthorizedRepoCellWrite,
  enterAuthorizedRepoCellWrite,
  evaluateRepoCellWriteAction,
  exitAuthorizedRepoCellWrite,
  repoCellWriteCoordinates,
} from "./repo-cell-write-authorization.ts";
import type { RepoCellApiContext, RepoCellContinuationWrite } from "./repo-cell-types.ts";
import type { RepoCellBinding, RepoCellQueueObservation, RepoTaskAction } from "./repo-cell-types.ts";
import { chainRepoCellWrite } from "./repo-cell.ts";
import { finishSpawn, spawnPublications, type SpawnPublication } from "./runtime-spawn-turns.ts";
import { admitRepoMode } from "./repo-mode.ts";

function mayRescueInfrastructureLatch(
  context: RepoCellApiContext,
  commandKind: "runtime-run" | "runtime-cancel" | "runtime-steer" | "runtime-handoff-claim",
  policyAction: RepoTaskAction,
  binding: RepoCellBinding,
): boolean {
  if (
    context.state === "attached" ||
    context.recoveryUncertain ||
    context.causeClass !== "infrastructure" ||
    commandKind !== "runtime-run" ||
    !["runtime-run", "runtime-spawn"].includes(policyAction.kind) ||
    policyAction.taskId != null ||
    binding.source !== "local"
  )
    return false;
  const cut = context.projection.readCut(),
    revision = context.store.readHead()?.revision ?? 0;
  return cut.status === "ready" && cut.watermark === revision && cut.sourceRevision === revision;
}

// Both RPC and recovered review continuations must leave the writer during provider work.
export function enqueueRuntimeContinuation(
  context: RepoCellApiContext,
  action: RepoTaskAction,
  binding: RepoCellBinding,
  work: NonNullable<Parameters<RepoCellContinuationWrite>[2]>,
): Promise<WriteReceiptDraft> {
  return enqueueRuntimePublication(
    context,
    "runtime-run",
    action,
    binding,
    work as unknown as (authorized: RepoCellBinding) => Promise<JsonObject>,
  ) as unknown as Promise<WriteReceiptDraft>;
}

// Spawn, cancellation, and runtime ingress share this writer-fenced publication boundary.
export function enqueueRuntimePublication(
  context: RepoCellApiContext,
  commandKind: "runtime-run" | "runtime-cancel" | "runtime-steer" | "runtime-handoff-claim",
  policyAction: RepoTaskAction,
  binding: RepoCellBinding,
  execute: (authorizedBinding: RepoCellBinding, revision: number) => JsonObject | Promise<JsonObject>,
  queueObservation?: RepoCellQueueObservation,
  onExecutionStart?: () => void,
): Promise<JsonObject> {
  const command = commandDescriptorForAction(commandKind),
    admission = admitRepoMode(context.mode, command, binding.source);
  if (!admission.ok) return Promise.reject(context.cellCodedError(admission.code, admission.nextAction));
  context.queueDepth += 1;
  const publication: SpawnPublication = {};
  const pending = chainRepoCellWrite(
    context.tail,
    async () => {
      onExecutionStart?.();
      const rescueLatch = mayRescueInfrastructureLatch(context, commandKind, policyAction, binding);
      if (context.state !== "attached" && !rescueLatch) await context.attemptRecovery();
      const queuedAdmission = admitRepoMode(context.mode, command, binding.source);
      if (!queuedAdmission.ok) throw context.cellCodedError(queuedAdmission.code, queuedAdmission.nextAction);
      if (context.state !== "attached" && !rescueLatch)
        throw context.cellCodedError("repo_unavailable", context.latched());
      assertCurrentWriter(context.activeWriter, context.writerToken, context.input.repoId);
      // An executor claim is verified at the same writer cut that authorizes and executes it.
      const claimed = bindVerifiedExecutorClaim({
          action: policyAction,
          binding,
          projection: context.projection,
          now: context.now(),
        }),
        revision = context.store.readHead()?.revision ?? 0,
        coordinates = repoCellWriteCoordinates(context.input),
        authorizationDecision = await evaluateRepoCellWriteAction({
          ...claimed,
          actionId: context.operationId(claimed.action, claimed.binding, context.input.repoId, revision),
          repoId: context.input.repoId,
          revision,
          now: context.now(),
          coordinates,
        });
      if (authorizationDecision.outcome === "denied")
        throw Object.assign(new Error(authorizationDecision.nextActions.join(" ")), {
          code: "authorization_denied",
          authorizationDecision,
        });
      context.activeWriterEpochFence = binding.withWriterEpochFence ?? null;
      context.activeWriterEpochFenceDescriptor = binding.writerEpochFence ?? null;
      try {
        let result: JsonObject;
        const previousAuthorizedWrite = currentAuthorizedRepoCellWrite();
        try {
          enterAuthorizedRepoCellWrite(
            context.store,
            authorizationDecision,
            claimed.action,
            claimed.binding,
            context.input.repoId,
            coordinates,
          );
          if (commandKind === "runtime-run" || commandKind === "runtime-handoff-claim")
            spawnPublications.set(authorizationDecision, publication);
          result = await execute({ ...claimed.binding, authorizationDecision }, revision);
          if (publication.pending) return result;
        } finally {
          spawnPublications.set(authorizationDecision, undefined);
          exitAuthorizedRepoCellWrite(previousAuthorizedWrite);
        }
        // A remote owner already returns the center's acceptance interval. Reattaching
        // acceptance against the edge store would replace that interval with a local
        // revision range (which can even run backwards), corrupting the center receipt.
        const hasAuthoritativeAcceptance = result.status === "accepted_durable" && result.acceptance !== null;
        const receipt =
          typeof result.opId === "string" && typeof result.outcome === "string" && !hasAuthoritativeAcceptance
            ? attachReceiptAcceptance(result as unknown as WriteReceipt, context.store, context.projection)
            : result;
        return {
          ...receipt,
          authorizationDecision: authorizationDecision as unknown as JsonObject,
        } as unknown as JsonObject;
      } finally {
        context.activeWriterEpochFence = null;
        context.activeWriterEpochFenceDescriptor = null;
      }
    },
    {
      queue: context.writeQueue,
      onDequeued: () => {
        context.queueDepth -= 1;
      },
      label: queueObservation?.label ?? { command: commandKind, requestId: null },
      ...(queueObservation ? { observation: queueObservation } : {}),
    },
  );
  context.tail = pending.then(
    () => undefined,
    () => undefined,
  );
  void pending.then(
    () => context.replica.kick(),
    () => context.replica.kick(),
  );
  // The tail owns just this turn. Provider work starts after the host releases its slot.
  return pending.then((result) =>
    publication.pending
      ? finishSpawn(publication.pending, (resume) =>
          enqueueRuntimePublication(
            context,
            commandKind,
            policyAction,
            binding,
            resume,
            queueObservation,
            onExecutionStart,
          ),
        )
      : result,
  );
}
