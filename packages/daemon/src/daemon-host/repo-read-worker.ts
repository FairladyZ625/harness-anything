import type { RepoCellBinding } from "./repo-cell-types.ts";
import { makeRepoReadRuntime } from "./repo-read-runtime.ts";
import { isPoisonedReaderError } from "./pg-reader-poison.ts";
import { withBorrowedReplicaGeneration } from "../fleet-sync/fleet/replica-generation.ts";
import type { RepoReadPayload, RepoWriterRequestV1 } from "./repo-writer-protocol.ts";

let runtime: ReturnType<typeof makeRepoReadRuntime> | null = null;
let configKey: string | null = null;
let frame: RepoReadPayload;

type ReadRuntimeFactory = (input: Parameters<typeof makeRepoReadRuntime>[0]) => ReturnType<typeof makeRepoReadRuntime>;

/** Executed by the existing worker request handler, with its shared receipt/error boundary. */
export async function executeRepoReadRequest(
  request: RepoWriterRequestV1,
  createRuntime: ReadRuntimeFactory = makeRepoReadRuntime,
): Promise<unknown> {
  frame = request.payload as RepoReadPayload;
  if (frame.method === "close") {
    await runtime?.close();
    runtime = null;
    configKey = null;
    return;
  }
  try {
    const key = JSON.stringify([frame.readerId, frame.config]);
    if (key !== configKey) {
      const previous = runtime;
      runtime = null;
      configKey = null;
      await previous?.close();
      runtime = createRuntime({
        ...frame.config,
        now: () => frame.now ?? new Date().toISOString(),
        fleetCursorSecret: () => frame.cursorSecret,
        runtimeInstances: () => frame.runtimeInstances ?? [],
        fleetRuntimeInstances: () => frame.fleetRuntimeInstances ?? [],
        edgeConfig: () => frame.edge?.config ?? null,
      });
      configKey = key;
    }
    return await withBorrowedReplicaGeneration(frame.edge?.pin, () => executeRead(request));
  } catch (error) {
    if (isPoisonedReaderError(error)) await discardRuntime();
    throw error;
  }
}

async function discardRuntime(): Promise<{ readonly closed: boolean; readonly error?: unknown }> {
  const current = runtime;
  runtime = null;
  configKey = null;
  if (!current) return { closed: true };
  try {
    await current.close();
    return { closed: true };
  } catch (error) {
    return { closed: false, error };
  }
}

function executeRead(request: RepoWriterRequestV1): unknown {
  const reader = runtime!,
    args = frame.args;
  // Live policy resolution stays on the host's asynchronous authority port. Query sessions
  // receive its completed decisions, never a provider object or refresh callback.
  const binding: RepoCellBinding | undefined = request.binding
    ? { ...request.binding, keycloakAuthorization: undefined }
    : undefined;
  let value: unknown;
  switch (frame.method) {
    case "read":
      value = reader.read(args[0] as never, args[1] as never, binding, args[2] as number | undefined);
      break;
    case "run":
      value = reader.run(
        args[0] as never,
        binding!,
        args[1] as import("./repo-cell-types.ts").RepoCellStatus | undefined,
      );
      break;
    case "explainBasis":
      value = reader.explainBasis(args[0] as never, binding);
      break;
    case "readNodeAutoClaimAssignments":
      value = reader.readNodeAutoClaimAssignments(binding);
      break;
    case "readNodeAutoClaimTaskBasis":
      value = reader.readNodeAutoClaimTaskBasis(
        args[0] as import("./node-auto-claim-basis.ts").NodeAutoClaimTaskBasisQuery,
      );
      break;
    case "readNodeAutoDispatchCandidates":
      value = reader.readNodeAutoDispatchCandidates(args[0] as import("./node-auto-dispatch.ts").NodeAutoDispatchQuery);
      break;
    case "observeTail":
      value = reader.observeTail(args[0] as never, args[1] as never, binding);
      break;
    case "readSession":
      value = reader.readSession(String(args[0]));
      break;
    case "readSettlementSession":
      value = reader.readSettlementSession(String(args[0]));
      break;
    case "canAttach":
      value = reader.canAttach(args[0] as never);
      break;
    case "readDispatchLifecycle":
      value = reader.readDispatchLifecycle(args[0] as import("@harness-anything/kernel").DispatchLifecycleQuery);
      break;
    case "readEventWitness":
      value = reader.readEventWitness(Number(args[0]));
      break;
    case "readPeerRequest":
      value = reader.readPeerRequest(String(args[0]), binding);
      break;
    case "taskIdForDocumentPath":
      value = reader.taskIdForDocumentPath(String(args[0]));
      break;
    case "readTaskAuthorizationMetadata":
      value = reader.readTaskAuthorizationMetadata(args[0] as readonly string[]);
      break;
    case "readTaskAuthorizationAncestry":
      value = reader.readTaskAuthorizationAncestry(args[0] as readonly string[]);
      break;
    case "inFlightWork":
      value = reader.inFlightWork(Number(args[0]));
      break;
    case "scheduleOccurrenceSettlementOwner":
      value = reader.scheduleOccurrenceSettlementOwner(args[0] as string | undefined);
      break;
    default:
      throw new Error(`Unknown repository read operation ${frame.method}.`);
  }
  return value;
}
