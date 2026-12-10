import type { RepoCellBinding } from "./repo-cell-types.ts";
import { makeRepoReadRuntime } from "./repo-read-runtime.ts";
import { isPoisonedReaderError } from "./pg-reader-poison.ts";
import { withBorrowedReplicaGeneration } from "../fleet-sync/fleet/replica-generation.ts";
import { MissingGitFactsError, withGitReadFacts } from "./task-delivery-containment-async.ts";
import type { RepoReadPayload, RepoWriterRequestV1 } from "./repo-writer-protocol.ts";

export const PG_READ_RUNTIME_CACHE_LIMIT = 32;

const pgRuntimes = new Map<string, ReturnType<typeof makeRepoReadRuntime>>();
let singleRuntime: ReturnType<typeof makeRepoReadRuntime> | null = null;
let singleConfigKey: string | null = null;
let frame: RepoReadPayload;

type ReadRuntimeFactory = (input: Parameters<typeof makeRepoReadRuntime>[0]) => ReturnType<typeof makeRepoReadRuntime>;

function isPostgresConfig(config: RepoReadPayload["config"]): boolean {
  return config.storage?.backend === "postgres";
}

export async function closeAllRepoReadRuntimes(): Promise<void> {
  const runtimes: ReturnType<typeof makeRepoReadRuntime>[] = [];
  if (singleRuntime) {
    runtimes.push(singleRuntime);
    singleRuntime = null;
    singleConfigKey = null;
  }
  for (const cached of pgRuntimes.values()) runtimes.push(cached);
  pgRuntimes.clear();
  let firstError: unknown;
  let hasError = false;
  for (const current of runtimes) {
    try {
      await current.close();
    } catch (error) {
      if (!hasError) {
        hasError = true;
        firstError = error;
      }
    }
  }
  if (hasError) throw firstError;
}

/** Executed by the existing worker request handler, with its shared receipt/error boundary. */
export async function executeRepoReadRequest(
  request: RepoWriterRequestV1,
  createRuntime: ReadRuntimeFactory = makeRepoReadRuntime,
  maxPgRuntimes: number = PG_READ_RUNTIME_CACHE_LIMIT,
): Promise<unknown> {
  frame = request.payload as RepoReadPayload;
  if (frame.method === "close") {
    await closeAllRepoReadRuntimes();
    return;
  }
  const key = JSON.stringify([frame.readerId, frame.config]);
  const postgres = isPostgresConfig(frame.config);
  const runtimeInput = {
    ...frame.config,
    now: () => frame.now ?? new Date().toISOString(),
    fleetCursorSecret: () => frame.cursorSecret,
    runtimeInstances: () => frame.runtimeInstances ?? [],
    fleetRuntimeInstances: () => frame.fleetRuntimeInstances ?? [],
    edgeConfig: () => frame.edge?.config ?? null,
  };
  let activeRuntime: ReturnType<typeof makeRepoReadRuntime> | null = null;
  try {
    if (postgres) {
      const cached = pgRuntimes.get(key);
      if (cached) {
        pgRuntimes.delete(key);
        pgRuntimes.set(key, cached);
        activeRuntime = cached;
      } else {
        const limit = Math.max(1, maxPgRuntimes);
        while (pgRuntimes.size >= limit) {
          const oldestKey = pgRuntimes.keys().next().value;
          if (oldestKey === undefined) break;
          const evicted = pgRuntimes.get(oldestKey);
          pgRuntimes.delete(oldestKey);
          await evicted?.close();
        }
        activeRuntime = createRuntime(runtimeInput);
        pgRuntimes.set(key, activeRuntime);
      }
    } else {
      if (key !== singleConfigKey) {
        const previous = singleRuntime;
        singleRuntime = null;
        singleConfigKey = null;
        await previous?.close();
        singleRuntime = createRuntime(runtimeInput);
        singleConfigKey = key;
      }
      activeRuntime = singleRuntime!;
    }
    return await withBorrowedReplicaGeneration(frame.edge?.pin, () =>
      withGitReadFacts(frame.gitFacts, () => executeRead(request, activeRuntime!)),
    );
  } catch (error) {
    if (error instanceof MissingGitFactsError) {
      return { schema: "harness-git-facts-needed/v1", questions: error.questions };
    }
    if (isPoisonedReaderError(error)) await discardRuntime(postgres, key, activeRuntime);
    throw error;
  }
}

async function discardRuntime(
  postgres: boolean,
  key: string,
  expected: ReturnType<typeof makeRepoReadRuntime> | null,
): Promise<{ readonly closed: boolean; readonly error?: unknown }> {
  let current: ReturnType<typeof makeRepoReadRuntime> | null = null;
  if (postgres) {
    const cached = pgRuntimes.get(key) ?? null;
    if (cached && (expected === null || cached === expected)) {
      pgRuntimes.delete(key);
      current = cached;
    }
  } else if (singleRuntime && (expected === null || singleRuntime === expected)) {
    current = singleRuntime;
    singleRuntime = null;
    singleConfigKey = null;
  }
  if (!current) return { closed: true };
  try {
    await current.close();
    return { closed: true };
  } catch (error) {
    return { closed: false, error };
  }
}

function executeRead(request: RepoWriterRequestV1, reader: ReturnType<typeof makeRepoReadRuntime>): unknown {
  const args = frame.args;
  // Live policy resolution stays on the host's asynchronous authority port. Query sessions
  // receive its completed decisions, never a provider object or refresh callback.
  const binding: RepoCellBinding | undefined = request.binding
    ? { ...request.binding, identityAuthorization: undefined }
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
