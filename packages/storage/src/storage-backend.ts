import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { TaskEventStoreError } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import { replayTaskStatuses } from "@harness-anything/kernel/internal/domain/task.ts";
import { taskIncludedByNodeMaterializationPolicy } from "@harness-anything/kernel/internal/domain/task-wip-policy.ts";
import type { TaskProjectionQueries } from "@harness-anything/kernel/internal/ports/task-projection.ts";
import type { StorageScope } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
import type { NodeTaskMaterializationPolicy } from "@harness-anything/kernel/internal/domain/task-wip-policy.ts";
import type { ContentBlobStoreConfig } from "./postgres/content-blob-store.ts";
export type { StorageScope } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
export type {
  ContentBlobStoreConfig,
  S3BlobStoreConfig,
  S3BlobStoreCredentialsConfig,
  S3BlobStoreCredentialsFromEnvConfig,
} from "./postgres/content-blob-store.ts";

export interface SqliteStorageBackendConfig {
  readonly backend?: "sqlite";
  readonly scope?: StorageScope;
  readonly nodeTaskMaterializationPolicy?: NodeTaskMaterializationPolicy;
}

export interface PostgresStorageBackendConfig {
  readonly backend: "postgres";
  readonly connectionString: string;
  readonly scope?: StorageScope;
  /** Management connection owns writer epochs; runtime traffic still uses the RLS role. */
  readonly authorityConnectionString?: string;
  /** Omitted means canonical data does not require a Git repository. */
  readonly gitFollower?: { readonly branch: string };
  /** Centers without agents may leave their authored tree unmaterialized. */
  readonly materialize?: boolean;
  readonly nodeTaskMaterializationPolicy?: NodeTaskMaterializationPolicy;
  /** Optional external S3-compatible content blob store for Claim-Check offloading. */
  readonly blobStore?: ContentBlobStoreConfig;
}

export interface PGliteStorageBackendConfig {
  /** A filesystem directory, `memory://...`, or another PGlite data-dir URI. */
  readonly backend: "pglite";
  readonly dataDir?: string;
  readonly scope?: StorageScope;
  readonly gitFollower?: { readonly branch: string };
  readonly materialize?: boolean;
  readonly nodeTaskMaterializationPolicy?: NodeTaskMaterializationPolicy;
}

export type StorageBackendConfig =
  | SqliteStorageBackendConfig
  | PostgresStorageBackendConfig
  | PGliteStorageBackendConfig;
export type StorageBackend = "sqlite" | "postgres" | "pglite";

/** Factories accept one configuration field; omitting it keeps the SQLite default. */
export interface StorageBackendOptions {
  readonly storage?: StorageBackendConfig;
}

export interface ResolvedStorageBackend {
  readonly backend: StorageBackend;
  readonly connectionString?: string;
  readonly dataDir?: string;
  readonly scope?: StorageScope;
}

export class UnsupportedStorageBackendError extends Error {
  readonly code = "backend_not_implemented";

  constructor(backend: StorageBackend) {
    super(`storage backend "${backend}" is not implemented by kernel Wave 1`);
    this.name = "UnsupportedStorageBackendError";
  }
}

export function resolveStorageBackend(options: StorageBackendOptions = {}): ResolvedStorageBackend {
  const config = options.storage;
  return {
    backend: config?.backend ?? "sqlite",
    ...(config?.backend === "postgres" ? { connectionString: config.connectionString } : {}),
    ...(config?.backend === "pglite" && config.dataDir !== undefined ? { dataDir: config.dataDir } : {}),
    ...(config?.scope === undefined ? {} : { scope: config.scope }),
  };
}

/** A selected physical commit entry must never silently open another persistence backend. */
export function storageForWriter<B extends StorageBackend>(
  storage: StorageBackendConfig | undefined,
  expected: B,
): Extract<StorageBackendConfig, { readonly backend?: B }> {
  const config: StorageBackendConfig = storage ?? { backend: "sqlite" };
  if ((config.backend ?? "sqlite") !== expected)
    throw new TypeError(`Writer entry ${expected} cannot open storage backend ${config.backend}`);
  return config as Extract<StorageBackendConfig, { readonly backend?: B }>;
}

export function unsupportedStorageBackendError(backend: StorageBackend): UnsupportedStorageBackendError {
  return new UnsupportedStorageBackendError(backend);
}

const TASK_PROJECTION_BATCH_SIZE = 500;

function chunkValues<T>(values: readonly T[], size = TASK_PROJECTION_BATCH_SIZE): readonly (readonly T[])[] {
  if (values.length <= size) return values.length === 0 ? [] : [values];
  const chunks: (readonly T[])[] = [];
  for (let offset = 0; offset < values.length; offset += size) chunks.push(values.slice(offset, offset + size));
  return chunks;
}

/** Enumerate only the node working set with indexed status and package-prefix reads. */
export function readNodeMaterializationDocuments(
  q: TaskProjectionQueries,
  policy: NodeTaskMaterializationPolicy,
  forced: readonly string[] = [],
  afterRevision?: number,
  previouslyMaterializedPaths: readonly string[] = [],
) {
  type Descriptor = ReturnType<typeof q.readDocuments>["documents"][number];
  const documents = new Map<string, Descriptor>();
  const page = (prefix: string, excludeTaskPackages = false) => {
    let afterPath: string | undefined;
    for (;;) {
      const result = q.readDocuments(prefix, {
        limit: storageReadPolicy.defaultValue.pageSizes.standard,
        excludeTaskPackages,
        ...(afterRevision === undefined ? {} : { afterRevision, includeHistory: true }),
        ...(afterPath === undefined ? {} : { afterPath }),
      });
      if (result.status !== "ready" || result.watermark !== result.sourceRevision)
        throw new TaskEventStoreError("publication_indeterminate", "Materialization projection is catching up");
      for (const document of result.documents) documents.set(document.path, document);
      if (result.page!.nextPath === null) break;
      afterPath = result.page!.nextPath;
    }
  };
  if (afterRevision !== undefined) {
    if (policy === "none") return [];
    page("");
    const packages = new Map<string, string>();
    for (const { path, retired } of documents.values())
      if (path.startsWith("tasks/task_")) {
        const prefix = path.split("/").slice(0, 2).join("/");
        if (!packages.has(prefix)) {
          const id = q.taskIdForDocumentPath(path);
          if (!id && !retired)
            throw new TaskEventStoreError(
              "publication_indeterminate",
              `Task materialization metadata is unavailable for ${prefix}; rebuild the projection`,
            );
          if (id) packages.set(prefix, id);
        }
      }
    const ids = [...new Set(packages.values())],
      tasks = chunkValues(ids).flatMap((taskIds) => q.readTaskIndex({ taskIds }).rows),
      full = new Set(
        tasks.filter((task) => taskIncludedByNodeMaterializationPolicy(policy, task)).map((task) => task.taskId),
      ),
      dependencies = chunkValues(ids.map((id) => `task/${id}`)).flatMap((targetRefs) =>
        q.readTaskRelationsByTargets(targetRefs, "depends-on").rows.filter((row) => row.state === "active"),
      ),
      sources = [...new Set(dependencies.map((row) => row.sourceRef.slice(5)))],
      active = new Set(
        chunkValues(sources)
          .flatMap((taskIds) => q.readTaskIndex({ taskIds, activePackagesOnly: true }).rows)
          .filter((row) => taskIncludedByNodeMaterializationPolicy("in_flight", row))
          .map((row) => `task/${row.taskId}`),
      ),
      held = new Set(dependencies.filter((row) => active.has(row.sourceRef)).map((row) => row.targetRef.slice(5)));
    const knownIds = new Set(tasks.map((task) => task.taskId));
    for (const [prefix, id] of packages)
      if (!knownIds.has(id))
        throw new TaskEventStoreError(
          "publication_indeterminate",
          `Task materialization metadata is unavailable for ${prefix}; rebuild the projection`,
        );
    return [...documents.values()].map((document) => {
      const id = packages.get(document.path.split("/").slice(0, 2).join("/")),
        included =
          !document.path.startsWith("tasks/task_") ||
          (id &&
            (full.has(id) ||
              (held.has(id) &&
                ["INDEX.md", "task_plan.md", "task-contract.json"].includes(document.path.split("/").at(-1)!))));
      return { ...document, retired: document.retired || !included };
    });
  }
  requireTaskMaterializationMetadata(q, previouslyMaterializedPaths);
  if (policy !== "none") {
    page("", true);
    const tasks = replayTaskStatuses
        .filter((status) => taskIncludedByNodeMaterializationPolicy(policy, { status }))
        .flatMap((status) => q.readTaskIndex({ status, activePackagesOnly: true }).rows),
      full = new Set(tasks.map(({ taskId }) => taskId));
    for (const task of tasks) if (task.packagePath) page(`${task.packagePath}/`);
    const sources = tasks
        .filter((task) => taskIncludedByNodeMaterializationPolicy("in_flight", task))
        .map(({ taskId }) => `task/${taskId}`),
      dependencies = chunkValues(sources).flatMap((batch) => q.readTaskRelationsBySources(batch, "depends-on").rows),
      targets = [
        ...new Set(
          dependencies
            .filter(({ state }) => state === "active")
            .flatMap(({ targetRef }) => /^task\/([^/]+)$/u.exec(targetRef)?.[1] ?? []),
        ),
      ].filter((id) => !full.has(id));
    for (const task of chunkValues(targets).flatMap((taskIds) => q.readTaskIndex({ taskIds }).rows))
      if (task.packagePath)
        for (const name of ["INDEX.md", "task_plan.md", "task-contract.json"]) {
          const document = q.readDocument(`${task.packagePath}/${name}`).document;
          if (document) documents.set(document.path, document);
        }
  }
  for (const path of forced) {
    const document =
      q.readDocument(path).document ?? (path.startsWith("tasks/task_") ? q.readDocumentHistory?.(path).document : null);
    if (document) documents.set(path, document);
  }
  return [...documents.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** Resolve only the task documents whose ownership changes with a node policy update. */
export function readNodeMaterializationPolicyDelta(
  q: TaskProjectionQueries,
  policy: Exclude<NodeTaskMaterializationPolicy, "none">,
  previouslyMaterializedPaths: readonly string[],
  previouslyAppliedPolicy: NodeTaskMaterializationPolicy,
  afterRevision: number,
): {
  readonly selectedPaths: readonly string[];
  readonly documents: readonly ReturnType<typeof q.readDocuments>["documents"][number][];
} {
  type Descriptor = ReturnType<typeof q.readDocuments>["documents"][number];
  const previousByTask = new Map<string, string[]>(),
    taskIdByPackage = new Map<string, string>();
  for (const logical of previouslyMaterializedPaths) {
    if (!logical.startsWith("tasks/task_") || logical.split("/").length < 3) continue;
    const packagePath = logical.split("/").slice(0, 2).join("/");
    let taskId = taskIdByPackage.get(packagePath);
    if (!taskId) {
      const owner = q.taskIdForDocumentPath(logical);
      if (!owner)
        throw new TaskEventStoreError(
          "publication_indeterminate",
          `Task materialization metadata is unavailable for ${packagePath}; rebuild the projection`,
        );
      taskId = owner;
      taskIdByPackage.set(packagePath, taskId);
    }
    const paths = previousByTask.get(taskId) ?? [];
    paths.push(logical);
    previousByTask.set(taskId, paths);
  }

  const indexedTasks = replayTaskStatuses.flatMap(
      (status) => q.readTaskIndex({ status, activePackagesOnly: true }).rows,
    ),
    eligibleTasks = indexedTasks.filter((task) => taskIncludedByNodeMaterializationPolicy(policy, task)),
    fullTaskIds = new Set(eligibleTasks.map(({ taskId }) => taskId)),
    newlyFullTaskIds = new Set(
      eligibleTasks
        .filter((task) => !taskIncludedByNodeMaterializationPolicy(previouslyAppliedPolicy, task))
        .map(({ taskId }) => taskId),
    ),
    inFlightSources = eligibleTasks
      .filter((task) => taskIncludedByNodeMaterializationPolicy("in_flight", task))
      .map(({ taskId }) => `task/${taskId}`),
    dependencies = chunkValues(inFlightSources).flatMap((sourceRefs) =>
      q.readTaskRelationsBySources(sourceRefs, "depends-on").rows.filter(({ state }) => state === "active"),
    ),
    targets = [...new Set(dependencies.flatMap(({ targetRef }) => /^task\/([^/]+)$/u.exec(targetRef)?.[1] ?? []))],
    heldTasks = chunkValues(targets)
      .flatMap((taskIds) => q.readTaskIndex({ taskIds }).rows)
      .filter((task) => task.packagePath && !fullTaskIds.has(task.taskId)),
    heldDocuments = new Map<string, Map<string, Descriptor>>();

  const changedDocuments = readNodeMaterializationDocuments(q, policy, [], afterRevision, previouslyMaterializedPaths);

  for (const task of heldTasks) {
    const documents = new Map<string, Descriptor>();
    for (const name of ["INDEX.md", "task_plan.md", "task-contract.json"]) {
      const logical = `${task.packagePath}/${name}`;
      const document = q.readDocument(logical).document;
      if (document) documents.set(logical, document);
    }
    heldDocuments.set(task.taskId, documents);
  }

  const selected = new Set<string>(),
    documents = new Map<string, Descriptor>();
  for (const document of changedDocuments) {
    selected.add(document.path);
    if (!document.retired) documents.set(document.path, document);
  }
  for (const [taskId, paths] of previousByTask) {
    if (fullTaskIds.has(taskId)) {
      if (newlyFullTaskIds.has(taskId)) for (const logical of paths) selected.add(logical);
      continue;
    }
    const held = heldDocuments.get(taskId);
    for (const logical of paths) {
      selected.add(logical);
      const document = held?.get(logical);
      if (document) documents.set(logical, document);
    }
  }
  for (const [taskId, held] of heldDocuments) {
    if (fullTaskIds.has(taskId)) continue;
    for (const [logical, document] of held) {
      selected.add(logical);
      documents.set(logical, document);
    }
  }

  for (const task of eligibleTasks) {
    if ((previousByTask.has(task.taskId) && !newlyFullTaskIds.has(task.taskId)) || !task.packagePath) continue;
    let afterPath: string | undefined;
    for (;;) {
      const page = q.readDocuments(`${task.packagePath}/`, {
        limit: storageReadPolicy.defaultValue.pageSizes.standard,
        ...(afterPath === undefined ? {} : { afterPath }),
      });
      if (page.status !== "ready" || page.watermark !== page.sourceRevision)
        throw new TaskEventStoreError("publication_indeterminate", "Materialization projection is catching up");
      for (const document of page.documents) {
        selected.add(document.path);
        documents.set(document.path, document);
      }
      if (page.page!.nextPath === null) break;
      afterPath = page.page!.nextPath;
    }
  }

  return { selectedPaths: [...selected].sort(), documents: [...documents.values()] };
}

/** Partial Task caches cannot authorize pruning files a follower already owns. */
export function requireTaskMaterializationMetadata(q: TaskProjectionQueries, paths: readonly string[]): void {
  // A damaged/partial cache cannot authorize deleting an already materialized Task package.
  // Validate only prior working-set roots, not the repository's completed Task history.
  const priorRoots = new Map<string, string>();
  for (const path of paths)
    if (path.startsWith("tasks/task_") && path.split("/").length > 2) {
      const prefix = path.split("/").slice(0, 2).join("/");
      if (priorRoots.has(prefix)) continue;
      const owner = q.taskIdForDocumentPath(path);
      if (!owner)
        throw new TaskEventStoreError(
          "publication_indeterminate",
          `Task materialization metadata is unavailable for ${prefix}; rebuild the projection`,
        );
      priorRoots.set(prefix, owner);
    }
  const priorIds = [...new Set(priorRoots.values())],
    known = new Set<string>();
  for (const batch of chunkValues(priorIds))
    if (typeof q.readTaskStatuses === "function") {
      for (const row of q.readTaskStatuses(batch).rows) known.add(row.taskId);
    } else {
      for (const row of q.readTaskIndex({ taskIds: batch }).rows) if (row.packagePath) known.add(row.taskId);
    }
  for (const [prefix, id] of priorRoots)
    if (!known.has(id))
      throw new TaskEventStoreError(
        "publication_indeterminate",
        `Task materialization metadata is unavailable for ${prefix}; rebuild the projection`,
      );
}
