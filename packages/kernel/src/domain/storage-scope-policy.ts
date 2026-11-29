import type { OntologyPolicyDeclaration, OntologyJudgmentDeclaration } from "./ontology-source.ts";

export interface StorageScope {
  readonly tenantId?: string;
  readonly projectId?: string;
  readonly readers?: readonly string[];
  readonly policyEpoch?: number;
}
export interface PostgresScopeClaims {
  readonly tenantId: string;
  readonly projectId: string;
  readonly policyEpoch: number;
}
export interface PostgresEventStoreScope extends PostgresScopeClaims {
  readonly readers: readonly string[];
}
type ScopeRow = Pick<PostgresEventStoreScope, "readers" | "policyEpoch">;
interface MigrationTuple {
  readonly scope: ScopeRow;
  readonly scopeSummary?: {
    readonly hasReaders: boolean;
    readonly hasNonZeroPolicyEpoch: boolean;
  };
}
export class StorageMigrationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "StorageMigrationError";
  }
}

export function resolvePostgresEventStoreScope(scope: StorageScope | undefined): PostgresEventStoreScope {
  if (
    typeof scope?.tenantId !== "string" ||
    !scope.tenantId ||
    typeof scope.projectId !== "string" ||
    !scope.projectId ||
    !Number.isSafeInteger(scope.policyEpoch) ||
    scope.policyEpoch! < 0
  )
    throw new TypeError("PostgreSQL storage requires tenant, project, and non-negative policy epoch scope");
  if (
    scope.readers !== undefined &&
    (!Array.isArray(scope.readers) || scope.readers.some((reader) => typeof reader !== "string" || !reader))
  )
    throw new TypeError("PostgreSQL readers must be an array of nonempty identities");
  return {
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    policyEpoch: scope.policyEpoch!,
    readers: scope.readers ?? [],
  };
}

export function assertPostgresClaims(claims: PostgresScopeClaims): void {
  if (!claims.tenantId || !claims.projectId || !Number.isSafeInteger(claims.policyEpoch) || claims.policyEpoch < 0)
    throw new TypeError("PostgreSQL scope claims require tenant, project, and a non-negative safe policy epoch.");
}

export function recordStorageScopeSummary(
  summary: { hasReaders: boolean; hasNonZeroPolicyEpoch: boolean },
  row: ScopeRow,
): void {
  if (row.readers.length > 0) summary.hasReaders = true;
  if (row.policyEpoch !== 0) summary.hasNonZeroPolicyEpoch = true;
}

export function assertSqliteMigrationScope(tuples: readonly MigrationTuple[]): void {
  if (tuples.length !== 1)
    throw new StorageMigrationError(
      "storage_migration_multiple_tuples",
      "SQLite requires exactly one tenant/project tuple",
    );
  const tuple = tuples[0]!;
  if (tuple.scope.readers.length > 0 || tuple.scopeSummary?.hasReaders)
    throw new StorageMigrationError("storage_migration_readers", "SQLite cannot enforce PostgreSQL readers");
  if (tuple.scope.policyEpoch !== 0 || tuple.scopeSummary?.hasNonZeroPolicyEpoch)
    throw new StorageMigrationError("storage_migration_policy_epoch", "SQLite cannot enforce policy_epoch");
}

export function assertPostgresStoreScope(repoId: string, scope: PostgresEventStoreScope): void {
  if (
    !repoId ||
    !scope.tenantId ||
    !scope.projectId ||
    !Number.isSafeInteger(scope.policyEpoch) ||
    scope.policyEpoch < 0 ||
    scope.readers.some((reader) => !reader)
  )
    throw new TypeError(
      "PostgreSQL event store requires repoId, tenantId, projectId, readers, and a non-negative policyEpoch scope",
    );
}

export const storageScopePolicy = {
  id: "storage-scope",
  ownerRef: "host",
  unit: "admission constraints",
  bounds:
    "PostgreSQL scopes require tenant/project and a non-negative safe epoch; SQLite migration accepts one tuple with no readers and epoch zero.",
  defaultValue: null,
  version: 1,
  scope: "storage-scope",
  reason: "Keep the existing admission rule and its unique pure implementation together.",
  fixtures: ["packages/storage/test/migration/storage-migration-recovery.integration.test.ts"],
  sources: [
    "policy:packages/kernel:packages/kernel/src/domain/storage-scope-policy.ts#resolvePostgresEventStoreScope:ba92d31e4752cfe77e5b624ae15c2bc8",
    "policy:packages/kernel:packages/kernel/src/domain/storage-scope-policy.ts#assertPostgresClaims:5312ed68cf1379a960ba250924adeb03",
    "policy:packages/kernel:packages/kernel/src/domain/storage-scope-policy.ts#assertSqliteMigrationScope:405121634b143757fed1459ef10ff407",
    "policy:packages/kernel:packages/kernel/src/domain/storage-scope-policy.ts#recordStorageScopeSummary:e30d1efbf48f0a824152b78e03373d3c",
    "policy:packages/storage:packages/storage/src/migration/manifest.ts#validateTuple.scopeSummary.hasNonZeroPolicyEpoch:bb5b2637783487deb837f3e8e4c5e81f",
    "policy:packages/storage:packages/storage/src/migration/postgres-endpoint.ts#openPgMigrationEndpoint.exportTuples.exportOneTuple.scopeSummary.hasNonZeroPolicyEpoch:bb5b2637783487deb837f3e8e4c5e81f",
    "policy:packages/storage:packages/storage/src/migration/sqlite-endpoint.ts#openSqliteMigrationEndpoint.readTuple.scopeSummary.hasNonZeroPolicyEpoch:bb5b2637783487deb837f3e8e4c5e81f",
    "policy:packages/kernel:packages/kernel/src/domain/storage-scope-policy.ts#assertPostgresStoreScope:65ffee98d53d13b57074855fe60cdec4",
    "policy:packages/daemon:packages/daemon/src/daemon-host/repo-mode.ts#entityActionCommandTopology.admission:a4d055f9412c87a6ddbcd189bb633bf5",
    "policy:packages/daemon:packages/daemon/src/daemon-host/repo-mode.ts#builtinOccurrenceCommandTopology:86945640cccf42d8d1e1bae20f80699e",
    "policy:packages/daemon:packages/daemon/src/daemon-host/repo-mode.ts#builtinOccurrenceCommandTopology.admission:5cd53ec8e9001a6c5d3b05646f3ef3fa",
    "policy:packages/daemon:packages/daemon/src/daemon-host/repo-read-runtime.ts#makeRepoReadRuntime.run:465f466485692736d9d306d2ea8069b5",
  ].map((candidateId) => ({ candidateId, route: "storage-scope" })),
} as const satisfies OntologyPolicyDeclaration;
export const storageScopePolicyJudgments = [
  {
    id: "assertPostgresClaims",
    symbol: "packages/kernel/src/domain/storage-scope-policy.ts#assertPostgresClaims",
    inputs: ["PostgreSQL scope"],
    output: "void or original admission error",
    failureCodes: [],
    explain:
      "PostgreSQL scopes require tenant/project and a non-negative safe epoch; SQLite migration accepts one tuple with no readers and epoch zero.",
    consumers: ["packages/storage/src/postgres/transaction.ts"],
    sources: [
      {
        candidateId:
          "judgment:packages/kernel:packages/kernel/src/domain/storage-scope-policy.ts#assertPostgresClaims:f0ccffe0a96162939a9d97508986334d",
        route: "storage-scope",
      },
    ],
  },
  {
    id: "assertSqliteMigrationScope",
    symbol: "packages/kernel/src/domain/storage-scope-policy.ts#assertSqliteMigrationScope",
    inputs: ["readonly migration scope tuples"],
    output: "void or original admission error",
    failureCodes: ["storage_migration_multiple_tuples", "storage_migration_readers", "storage_migration_policy_epoch"],
    explain:
      "PostgreSQL scopes require tenant/project and a non-negative safe epoch; SQLite migration accepts one tuple with no readers and epoch zero.",
    consumers: ["packages/storage/src/migration/engine.ts"],
    sources: [
      {
        candidateId:
          "judgment:packages/kernel:packages/kernel/src/domain/storage-scope-policy.ts#assertSqliteMigrationScope:06facb6c63e4b47799bf86725828c437",
        route: "storage-scope",
      },
    ],
  },
  {
    id: "assertPostgresStoreScope",
    symbol: "packages/kernel/src/domain/storage-scope-policy.ts#assertPostgresStoreScope",
    inputs: ["PostgreSQL scope"],
    output: "void or original admission error",
    failureCodes: [],
    explain:
      "PostgreSQL scopes require tenant/project and a non-negative safe epoch; SQLite migration accepts one tuple with no readers and epoch zero.",
    consumers: ["packages/storage/src/postgres/pg-task-event-store.ts"],
    sources: [
      {
        candidateId:
          "judgment:packages/kernel:packages/kernel/src/domain/storage-scope-policy.ts#assertPostgresStoreScope:6958500735257de91121860ec1af2a86",
        route: "storage-scope",
      },
    ],
  },
] as const satisfies readonly OntologyJudgmentDeclaration[];
