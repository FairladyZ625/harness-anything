import type { AuthorizationDecision } from "@harness-anything/kernel";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import type { RuntimeSpawnerContext } from "./runtime-spawn-context.ts";
import { readDispatchLifecycle, readyDispatchLifecycle } from "./runtime-dispatch-admission.ts";
import { cancelRuntime } from "./runtime-spawn-control.ts";
import type { ActiveRuntime, RuntimeBinding } from "./runtime-spawn-types.ts";
import { runtimeSpawnError } from "../runtime-engine/runtime-spawn-errors.ts";

// Each next() inherits the current writer's storage slot. Continuing an awaited
// promise instead would retain the preceding turn's expired slot.
type ProviderWork = () => Promise<void>;
export type SpawnTurns = AsyncGenerator<ProviderWork, JsonObject, RuntimeBinding>;
type Suspension = { work: ProviderWork; turns: SpawnTurns };
export interface SpawnPublication {
  pending?: Suspension;
}
// Automatic reviewers rebuild their binding but keep the writer's decision. Bind only
// that turn, without persisting queue state on a runtime, claim, or receipt.
export const spawnPublications = new WeakMap<AuthorizationDecision, SpawnPublication | undefined>();

export async function advanceSpawn(
  turns: SpawnTurns,
  binding: RuntimeBinding,
  failure?: { error: unknown },
): Promise<JsonObject> {
  const publication = binding.authorizationDecision && spawnPublications.get(binding.authorizationDecision);
  let step = await (failure ? turns.throw(failure.error) : turns.next(binding));
  while (!step.done) {
    if (publication) {
      publication.pending = { work: step.value, turns };
      return {};
    }
    // Standalone and edge spawners have no enclosing publication turn.
    const error = await observe(step.value);
    step = await (error ? turns.throw(error.error) : turns.next(binding));
  }
  return step.value;
}

async function observe(work: ProviderWork) {
  try {
    await work();
  } catch (error) {
    return { error };
  }
}

export async function finishSpawn(
  { work, turns }: Suspension,
  publishTurn: (execute: (binding: RuntimeBinding) => Promise<JsonObject>) => Promise<JsonObject>,
): Promise<JsonObject> {
  const failure = await observe(work);
  let entered = false;
  try {
    return await publishTurn((binding) => {
      entered = true;
      return advanceSpawn(turns, binding, failure);
    });
  } catch (error) {
    // Reauthorization or slot acquisition failed before the attempt could unwind.
    if (!entered) await turns.throw(error);
    throw error;
  }
}

// Hold shutdown open through rollback, even when the login RPC cannot be cancelled.
export function pendingRuntimeSpawns() {
  const abort = new AbortController();
  const drained = Promise.withResolvers<void>();
  let count = 0;
  async function* track(turns: SpawnTurns): SpawnTurns {
    abort.signal.throwIfAborted();
    count++;
    try {
      return yield* turns;
    } finally {
      if (--count === 0 && abort.signal.aborted) drained.resolve();
    }
  }
  return {
    track,
    signal: abort.signal,
    idle: () => count === 0,
    stop: async () => {
      abort.abort(runtimeSpawnError("daemon_closed", "Runtime spawner closed."));
      if (count) await drained.promise;
    },
    wait: async (work: Promise<void>) => {
      const cancelled = Promise.withResolvers<never>();
      const onAbort = () => cancelled.reject(abort.signal.reason);
      abort.signal.addEventListener("abort", onAbort, { once: true });
      if (abort.signal.aborted) onAbort();
      try {
        await Promise.race([work, cancelled.promise]);
      } finally {
        abort.signal.removeEventListener("abort", onAbort);
      }
    },
  };
}

// Admission consumed the source and dispatch key. Rechecking those would reject
// the attempt itself. Read its current lease and stop state at the center instead.
export async function verifyAdmittedResume(context: RuntimeSpawnerContext, active: ActiveRuntime) {
  const [view] = readyDispatchLifecycle(
    await readDispatchLifecycle(context, { by: "dispatch", dispatchIds: [active.dispatchId] }),
    runtimeSpawnError,
  );
  if (view?.attempt.cancelRequestedAt && !active.cancelRequested && !view.policy.attemptSettled)
    await cancelRuntime(context, { runtimeSessionId: active.runtimeSessionId }, active.binding);
  if (active.cancelRequested)
    throw runtimeSpawnError("runtime_resume_failed", "Runtime cancelled during provider confirmation.");
  if (!view?.policy.canWrite || view.attempt.task?.leaseReleased)
    throw runtimeSpawnError("execution_scope_mismatch", "Resume no longer owns the admitted dispatch.");
}
