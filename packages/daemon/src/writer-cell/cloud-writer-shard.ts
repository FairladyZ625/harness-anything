import path from "node:path";
import { appendProgress } from "@harness-anything/application/internal/commands/task-progress-append.ts";
import { taskMutation } from "@harness-anything/application/internal/commands/task-mutation.ts";
import { compileTaskMutationWrite } from "@harness-anything/application/internal/commands/task-mutation-write.ts";
import { isTaskProgressEvent } from "@harness-anything/kernel/internal/domain/task-progress-event.ts";
import { stableStringify } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { nonCryptoHex } from "@harness-anything/kernel/internal/integrity/non-crypto-fingerprint.ts";
import type { CanonicalWriteBundle } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import {
  createWriteAuthorizationBoundary,
  resourceScopeForAuthorizedWrite,
  type AuthorizedCapability,
  type AuthorizedTargetCheck,
  type AuthorizedWriteScopeInput,
} from "@harness-anything/kernel/internal/domain/authorization-capability.ts";
import type {
  ActorIdentity,
  AuthorizationDecision,
  CanonicalEventAppendReceipt,
  CanonicalEventCut,
  CanonicalEventStore,
  CanonicalEventV1,
  TaskProjection,
  WriteSource,
} from "@harness-anything/kernel";
import {
  cloudCompletionContext,
  requestedExpectedRevision,
  verifyReplayPayload,
} from "./cloud-writer-shard-helpers.ts";

/** A writer with no checkout. Layout discovery starts here and must not assume a task worktree. */
export const CLOUD_WRITER_ROOT = path.join(path.parse(process.cwd()).root, "harness-cloud-writer");

/** PostgreSQL commit path. The fence and the canonical append are awaited pool calls. */
export interface CloudNativeCommit {
  readonly withFence: <T>(operation: () => Promise<T>) => Promise<T>;
  readonly commit: (bundle: CanonicalWriteBundle) => Promise<void>;
}

/** One repository this shard owns as its single writer. */
export interface CloudWriterRepository {
  readonly writeScope?: Pick<AuthorizedWriteScopeInput, "tenantId" | "projectId" | "writerEpoch">;
  readonly store: CanonicalEventStore;
  readonly projection: TaskProjection;
  /** Runs one write turn while this shard's writer epoch is current; a successor's epoch makes it
   *  throw `writer_epoch_stale` before the turn reads or appends anything. */
  readonly withAppendFence: <T>(operation: () => T) => T;
  /** When present, the canonical append waits on the async pool instead of the synchronous bridge. */
  readonly native?: CloudNativeCommit;
}

export type CloudWriteAuthorizationResult =
  | {
      readonly outcome: "allowed";
      readonly actor: ActorIdentity;
      readonly authorizationDecision?: AuthorizationDecision;
    }
  | { readonly outcome: "unauthenticated" }
  | { readonly outcome: "denied" }
  | { readonly outcome: "unavailable" };

export interface CloudWriteAuthorizer {
  readonly authorizeRepositoryWrite: (input: {
    readonly token: string;
    readonly repoId: string;
    readonly signal: AbortSignal;
  }) => Promise<CloudWriteAuthorizationResult>;
}

/** An accepted write the outbox publishes after the write turn has released its fence. */
export interface CloudOutboxRecord {
  readonly repoId: string;
  readonly opId: string;
  readonly revision: number;
  readonly cut: CanonicalEventCut;
}

export interface CloudWriterShardOptions {
  readonly repositories: ReadonlyMap<string, CloudWriterRepository>;
  readonly authorizer: CloudWriteAuthorizer;
  /** Write source stamped on every event this shard appends. */
  readonly source: WriteSource;
  /** Admitted requests, including those waiting for authorization; beyond it the shard sheds load. */
  readonly maxInFlight: number;
  /** Authorization deadline; defaults to the declared storage request deadline. */
  readonly authorizationTimeoutMs?: number;
  readonly now?: () => string;
  /** Asynchronous outbox publisher. It runs after the response is decided and never holds the fence. */
  readonly publish?: (record: CloudOutboxRecord) => Promise<void>;
  readonly onError?: (error: unknown) => void;
}

export interface CloudWriteReceipt {
  readonly outcome: "applied";
  readonly opId: string;
  readonly revision: number;
  readonly taskId: string;
  readonly eventType: string;
}

export interface CloudWriterShard {
  readonly handle: (request: Request) => Promise<Response>;
  /** Settles every scheduled outbox publication. */
  readonly drain: () => Promise<void>;
}

const MUTATION_KINDS = new Set(["task-amend", "task-archive", "task-reopen", "task-delete", "task-release"]);
const PROGRESS_KIND = "task-progress-append";
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,200}$/u;
const MAX_ACCEPTED_FINGERPRINTS = 8192;
const WRITE_ONLY_HEADERS: ReadonlyArray<readonly [string, string]> = [["allow", "POST"]];
const OVERLOAD_HEADERS: ReadonlyArray<readonly [string, string]> = [["retry-after", "1"]];
const BEARER_CHALLENGE_HEADERS: ReadonlyArray<readonly [string, string]> = [["www-authenticate", "Bearer"]];

/**
 * Stateful single-writer shard for POST /v1/repositories/{repoId}/commands. A PostgreSQL repository
 * commits through its async pool, so one repository's SyncRep wait leaves the event loop free for
 * another repository. SQLite and embedded repositories still run the write turn synchronously
 * inside the writer-epoch fence. A successor epoch refuses the stale shard. The operation id
 * derives from the caller's principal and `idempotency-key`, so a retry replays the accepted
 * receipt instead of appending again. Outbox publication runs after the fence is released.
 */
export function createCloudWriterShard(options: CloudWriterShardOptions): CloudWriterShard {
  const authorizationTimeoutMs = options.authorizationTimeoutMs ?? storageReadPolicy.defaultValue.deadlines.query;
  if (!isPositiveSafeInteger(options.maxInFlight) || !isPositiveSafeInteger(authorizationTimeoutMs))
    throw new RangeError("Cloud writer admission requires positive, bounded limits.");
  const repositories = new Map(options.repositories),
    fenced = new Set<string>(),
    acceptedFingerprints: FingerprintCache = { active: new Map(), previous: new Map() },
    now = options.now ?? (() => new Date().toISOString());
  const boundary = createWriteAuthorizationBoundary(
    async ({
      token,
      repoId,
      signal,
      request,
    }: {
      token: string;
      repoId: string;
      signal: AbortSignal;
      request: Request;
    }) => {
      const verdict = await authorize(options.authorizer, token, repoId, signal);
      const repository = repositories.get(repoId);
      if (!repository) throw new WriteFault(404, "repository_not_found");
      if (fenced.has(repoId)) throw new WriteFault(409, "writer_epoch_stale");
      const action = parseAction(await request.json().catch(() => null));
      return { ...verdict, repository, action };
    },
    (verdict, { repoId }) => ({
      ...cloudWriteScope(repoId, verdict.action, verdict.actor, verdict.repository),
      actor: verdict.authorizationDecision?.actor ?? verdict.actor,
      targetEntityRef: verdict.authorizationDecision?.subject ?? cloudTaskTarget(verdict.action.taskId),
    }),
  );
  let inFlight = 0,
    // One ordered outbox chain: records publish in acceptance order, after their write turn.
    outbox: Promise<void> = Promise.resolve();

  const schedulePublication = (record: CloudOutboxRecord) => {
    const publish = options.publish;
    if (!publish) return;
    outbox = outbox
      .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
      .then(() => publish(record))
      .catch((error: unknown) => {
        consumeKnownError(error);
        options.onError?.(error);
      });
  };

  const handle = async (request: Request): Promise<Response> => {
    const match = /^\/v1\/repositories\/([A-Za-z0-9._-]{1,256})\/commands$/u.exec(new URL(request.url).pathname);
    if (!match) return fault(404, "route_not_found");
    if (request.method !== "POST") return fault(405, "method_not_allowed", WRITE_ONLY_HEADERS);
    const repoId = match[1]!;
    const token = /^Bearer ([^\s,]+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!token) return fault(401, "authentication_required", BEARER_CHALLENGE_HEADERS);
    const idempotencyKey = request.headers.get("idempotency-key");
    if (idempotencyKey === null || !IDEMPOTENCY_KEY.test(idempotencyKey)) return fault(400, "idempotency_key_required");
    if (inFlight >= options.maxInFlight) return fault(429, "write_overloaded", OVERLOAD_HEADERS);
    inFlight++;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(authorizationTimeoutMs)]);
    try {
      const { decision, capability } = await boundary.authorize({ token, repoId, signal, request });
      if (!capability) return fault(403, "authorization_denied");
      const { repository, action, actor, authorizationDecision } = decision;
      const binding = {
        actor,
        source: options.source,
        ...(authorizationDecision ? { authorizationDecision } : {}),
      };
      const opId = `cloud-${nonCryptoHex(stableStringify({ repoId, person: actor.principal, idempotencyKey }), 64)}`;
      const persistence = {
        capability,
        commit: boundary.commit,
        scope: cloudWriteScope(repoId, action, actor, repository),
      };
      const result = repository.native
        ? await executeWriteYielding(repository, repoId, action, binding, opId, now, acceptedFingerprints, persistence)
        : repository.withAppendFence(() => {
            const store: CanonicalEventStore = {
              ...repository.store,
              append: (bundle) => persistCloudWrite(persistence, bundle, repository.store.append),
            };
            return executeWrite({ ...repository, store }, repoId, action, binding, opId, now, acceptedFingerprints);
          });
      if (result.appended) schedulePublication({ repoId, ...result.appended });
      return Response.json(
        { receipt: result.receipt, replayed: result.appended === null },
        {
          headers: [
            ["cache-control", "no-store"],
            ...(result.appended === null ? [["idempotent-replay", "true"] as [string, string]] : []),
          ],
        },
      );
    } catch (error) {
      if (error instanceof WriteFault) return fault(error.status, error.code, error.headers);
      if (signal.aborted) return fault(request.signal.aborted ? 499 : 504, "authorization_timeout");
      const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : null;
      if (code === "writer_epoch_stale") {
        fenced.add(repoId);
        return fault(409, code);
      }
      if (code === "op_conflict" || code === "idempotency_key_reused") return fault(409, "idempotency_key_reused");
      if (code === "revision_conflict")
        return fault(409, "revision_conflict", [], error instanceof Error ? error.message : undefined);
      if (code !== null) return fault(422, code, [], error instanceof Error ? error.message : undefined);
      options.onError?.(error);
      return fault(500, "write_failed");
    } finally {
      inFlight--;
    }
  };

  return {
    handle,
    drain: async () => {
      let settled: Promise<void>;
      do {
        settled = outbox;
        await settled;
      } while (settled !== outbox);
    },
  };
}

type CloudBinding = {
  readonly actor: ActorIdentity;
  readonly source: WriteSource;
  readonly authorizationDecision?: AuthorizationDecision;
};

function cloudTaskTarget(taskId: unknown): string {
  return `task/${requiredCellText(taskId, "taskId")}`;
}

function cloudWriteScope(
  repoId: string,
  action: Readonly<Record<string, unknown>> & { readonly kind: string },
  actor: ActorIdentity,
  repository: CloudWriterRepository,
): AuthorizedWriteScopeInput {
  return {
    ...repository.writeScope,
    action: action.kind,
    repoId,
    actor,
    targetEntityRef: cloudTaskTarget(action.taskId),
  };
}

type CloudWritePersistence = {
  readonly capability: AuthorizedCapability;
  readonly scope: AuthorizedWriteScopeInput;
  readonly commit: <Result>(
    capability: AuthorizedCapability,
    target: AuthorizedTargetCheck,
    persist: () => Result,
  ) => Result;
};

function persistCloudWrite<Result>(
  { capability, scope, commit }: CloudWritePersistence,
  bundle: CanonicalWriteBundle,
  persist: (bundle: CanonicalWriteBundle) => Result,
): Result {
  const target = resourceScopeForAuthorizedWrite({
    ...scope,
    actor: bundle.event.actor,
    targetEntityRef: cloudTaskTarget(cloudEventTaskId(bundle.event)),
  });
  return commit(capability, target, () => persist(bundle));
}

type FingerprintCache = {
  active: Map<string, string>;
  previous: Map<string, string>;
};

async function executeWriteYielding(
  repository: CloudWriterRepository,
  repoId: string,
  action: Readonly<Record<string, unknown>> & { readonly kind: string },
  binding: CloudBinding,
  opId: string,
  now: () => string,
  acceptedFingerprints: FingerprintCache,
  persistence: CloudWritePersistence,
): Promise<{ readonly receipt: CloudWriteReceipt; readonly appended: Omit<CloudOutboxRecord, "repoId"> | null }> {
  const native = repository.native!;
  const staged = new Map<string, CanonicalEventV1>();
  let bundle: CanonicalWriteBundle | undefined;
  const recording: CloudWriterRepository = {
    store: {
      ...repository.store,
      readEvent: (id) => staged.get(id) ?? repository.store.readEvent(id),
      append: (next) => {
        bundle = next;
        staged.set(next.event.opId, next.event);
        for (const member of next.preceding ?? []) staged.set(member.event.opId, member.event);
        return {
          status: "applied",
          event: next.event,
          revision: next.event.workspaceRevision,
          commitSha: null,
          cut: repository.store.publication(next.event).cut,
          metrics: { gitProcesses: 0, nodeSyncs: 0, changedPaths: [] },
        };
      },
    },
    projection: new Proxy(repository.projection, {
      get(target, property, receiver) {
        if (property === "apply") return () => ({ metrics: { storeTransactions: 1, reducedItems: 1 } });
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
    withAppendFence: (operation) => operation(),
  };
  return await native.withFence(async () => {
    const prepared = executeWrite(recording, repoId, action, binding, opId, now, acceptedFingerprints, true);
    if (bundle) {
      await persistCloudWrite(persistence, bundle, native.commit);
      if (prepared.fingerprint !== undefined) {
        rememberFingerprint(acceptedFingerprints, opId, prepared.fingerprint);
      }
      repository.projection.apply(bundle.event, bundle.plan);
    }
    return { receipt: prepared.receipt, appended: prepared.appended };
  });
}

function executeWrite(
  repository: CloudWriterRepository,
  repoId: string,
  action: Readonly<Record<string, unknown>> & { readonly kind: string },
  binding: CloudBinding,
  opId: string,
  now: () => string,
  acceptedFingerprints: FingerprintCache,
  deferFingerprint = false,
): {
  readonly receipt: CloudWriteReceipt;
  readonly appended: Omit<CloudOutboxRecord, "repoId"> | null;
  readonly fingerprint?: string;
} {
  const { store, projection } = repository,
    fingerprint = nonCryptoHex(stableStringify(action), 64),
    existing = store.readEvent(opId);
  if (existing) {
    const accepted = acceptedFingerprints.active.get(opId) ?? acceptedFingerprints.previous.get(opId);
    verifyReplayPayload(existing, action, opId, accepted, fingerprint, codedError);
    return { receipt: receiptFor(existing, opId), appended: null };
  }
  const expectedRevision = requestedExpectedRevision(action);
  const port = {
    input: { repoId },
    store,
    projection,
    now,
    operationId: () => opId,
    cellCodedError: codedError,
    requiredCellText,
    publicPublication: (value: Pick<CanonicalEventAppendReceipt, "commitSha" | "cut">) => ({
      commitSha: value.commitSha?.sha ?? null,
      cut: value.cut,
    }),
    progressReceipt: (event: CanonicalEventV1) => ({
      outcome: "applied" as const,
      opId,
      revision: event.workspaceRevision,
      evidence: `event-object:${opId}`,
      visibility: "center" as const,
      proof: {
        committedRevision: event.workspaceRevision,
        appliedCut: event.workspaceRevision,
        durable: true,
        canonicalVisible: true,
        worktreeVisible: false,
      },
    }),
    projectedTaskExists: (targetTaskId: string) => {
      const cut = projection.readCut();
      if (cut.watermark !== cut.sourceRevision)
        throw codedError(
          "content_not_ready",
          `Task identity projection is behind the canonical event stream: watermark ${String(cut.watermark)}, ` +
            `source revision ${String(cut.sourceRevision)}.`,
        );
      return projection.readTaskExists(targetTaskId);
    },
    // A cloud shard tracks no host-local dispatch index; supersede, which needs it, is not routed here.
    readDispatchLiveEntries: () => [],
  };
  if (action.kind === PROGRESS_KIND) {
    if (expectedRevision !== undefined) {
      const taskId = requiredCellText(action.taskId, "taskId"),
        current = projection.read(taskId);
      if (current.status === "ready" && current.snapshot.task && current.snapshot.revision !== expectedRevision)
        throw new CodedError(
          "revision_conflict",
          `Task ${taskId} is at revision ${String(current.snapshot.revision)}; expected ${String(expectedRevision)}.`,
        );
    }
    appendProgress(port, action, binding);
  } else {
    const taskId = requiredCellText(action.taskId, "taskId"),
      current = projection.read(taskId);
    if (current.status !== "ready" || !current.snapshot.task || !current.packagePath)
      throw new CodedError("task_not_found", `Task ${taskId} is not ready in this repository's projection.`);
    if (expectedRevision !== undefined && current.snapshot.revision !== expectedRevision)
      throw new CodedError(
        "revision_conflict",
        `Task ${taskId} is at revision ${String(current.snapshot.revision)}; expected ${String(expectedRevision)}.`,
      );
    const packagePath = current.packagePath,
      mutation = taskMutation(port, action, current.snapshot.task, current.snapshot, binding),
      compiled = compileTaskMutationWrite({
        taskId,
        packagePath,
        snapshot: current.snapshot,
        mutation,
        binding,
        opId,
        workspaceRevision: (store.readHead()?.revision ?? 0) + 1,
        occurredAt: now(),
        readDocument: (target) => {
          const active = projection.readDocument(target),
            read = active.document ? active : (projection.readDocumentHistory?.(target) ?? active);
          if (read.status !== "ready")
            throw new CodedError(
              "content_not_ready",
              `Retry ${action.kind} after document projection ${target} catches up.`,
            );
          return read.document
            ? { path: target, body: read.document.body, blobSha256: read.document.blobSha256 }
            : null;
        },
        completionContext: (next) => cloudCompletionContext(projection, taskId, next, current.status, codedError),
      });
    store.append(compiled);
    projection.apply(compiled.event, compiled.plan);
  }
  const event = store.readEvent(opId);
  if (event === null) throw new CodedError("write_not_accepted", `Write ${opId} was not appended.`);
  if (!deferFingerprint) rememberFingerprint(acceptedFingerprints, opId, fingerprint);
  return {
    receipt: receiptFor(event, opId),
    appended: { opId, revision: event.workspaceRevision, cut: store.publication(event).cut },
    fingerprint,
  };
}

function rememberFingerprint(fingerprints: FingerprintCache, opId: string, fingerprint: string): void {
  if (!fingerprints.active.has(opId) && fingerprints.active.size >= MAX_ACCEPTED_FINGERPRINTS) {
    fingerprints.previous = fingerprints.active;
    fingerprints.active = new Map();
  }
  fingerprints.active.set(opId, fingerprint);
}

/** The accepted receipt is a function of the stored event alone, so a replay returns it unchanged. */
function receiptFor(event: CanonicalEventV1, opId: string): CloudWriteReceipt {
  return {
    outcome: "applied",
    opId,
    revision: event.workspaceRevision,
    taskId: cloudEventTaskId(event),
    eventType:
      "type" in event && typeof event.type === "string" ? event.type : (event as { readonly schema: string }).schema,
  };
}

function cloudEventTaskId(event: CanonicalEventV1): string {
  if ("taskId" in event && typeof event.taskId === "string") return event.taskId;
  return isTaskProgressEvent(event) ? event.payload.taskId : "";
}

function parseAction(value: unknown): Readonly<Record<string, unknown>> & { readonly kind: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new WriteFault(400, "invalid_command");
  const action = value as Record<string, unknown>;
  if (typeof action.kind !== "string" || !(MUTATION_KINDS.has(action.kind) || action.kind === PROGRESS_KIND))
    throw new WriteFault(400, "unsupported_command");
  if (action.dryRun !== undefined) throw new WriteFault(400, "invalid_command");
  if (action.expectedRevision !== undefined && !isNonNegativeSafeInteger(action.expectedRevision))
    throw new WriteFault(400, "invalid_command");
  if (action.expectedVersion !== undefined && !isNonNegativeSafeInteger(action.expectedVersion))
    throw new WriteFault(400, "invalid_command");
  if (
    action.expectedRevision !== undefined &&
    action.expectedVersion !== undefined &&
    action.expectedRevision !== action.expectedVersion
  )
    throw new WriteFault(400, "invalid_command");
  return action as Readonly<Record<string, unknown>> & { readonly kind: string };
}

async function authorize(
  authorizer: CloudWriteAuthorizer,
  token: string,
  repoId: string,
  signal: AbortSignal,
): Promise<Extract<CloudWriteAuthorizationResult, { readonly outcome: "allowed" }>> {
  const decision = await authorizer.authorizeRepositoryWrite({ token, repoId, signal });
  if (decision.outcome === "unauthenticated")
    throw new WriteFault(401, "authentication_required", BEARER_CHALLENGE_HEADERS);
  if (decision.outcome === "unavailable") throw new WriteFault(503, "identity_unavailable");
  if (decision.outcome !== "allowed" || decision.authorizationDecision?.outcome === "denied")
    throw new WriteFault(403, "authorization_denied");
  return decision;
}

class CodedError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function codedError(code: string, message: string): Error {
  return new CodedError(code, message);
}

function requiredCellText(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new CodedError("invalid_command", `${name} is required.`);
  return value.trim();
}

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

class WriteFault extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;

  constructor(status: number, code: string, headers: ReadonlyArray<readonly [string, string]> = []) {
    super(code);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

function fault(
  status: number,
  code: string,
  extraHeaders: ReadonlyArray<readonly [string, string]> = [],
  message?: string,
): Response {
  const headers = new Headers([
    ["cache-control", "no-store"],
    ...extraHeaders.map(([name, value]): [string, string] => [name, value]),
  ]);
  return Response.json({ error: { code, ...(message === undefined ? {} : { message }) } }, { status, headers });
}
