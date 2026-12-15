// harness-test-tier: integration
// dec_9284BD6119D453EEECEED62450 分片 C(测试先行): 基础备份包行为。
// 覆盖:写入继续时备份固定单一 N/S;首条流记录在备份位置之后(首次同步不逐行 rebuild);
// 整包字节损坏/截断被拒绝且不切换 generation;同一 N/S 的三个边缘拿到同一份包;传输期间中心可响应。
// 待对齐: 见 fleet-replication.fixture.ts 文件头——本文件只经 fixture 与子进程驱动真实边界。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { describe } from "node:test";
import { type DaemonEventCursor, followDaemonEvents } from "@harness-anything/daemon/client/sdk";
import { type CanonicalEventV1, sha256Text } from "@harness-anything/kernel";
import type { CanonicalWriteBundle } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import {
  DEFAULT_REPLICA_LOG_WINDOW_COMMITS,
  makeTaskEventReader,
  makeTaskEventStore,
  makeTaskProjection,
  openPersistentWriterEpoch,
  withWriterEpochFenceDescriptor,
  type WriterEpochFenceDescriptor,
} from "@harness-anything/storage";
import { waitForArrival, watchDirectoryArrival } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { pgRuntimeFixture } from "../../storage/test/postgres/pg-runtime.fixture.ts";
import { withTempStoreAsync } from "../../storage/test/store/helpers.ts";
import { localUserDaemonEndpoint, openDaemonJsonRpcClientAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import { openPgCloudWriterRepository } from "../src/writer-cell/cloud-writer-pg-repository.ts";
import {
  type CloudOutboxRecord,
  type CloudWriterRepository,
  createCloudWriterShard,
} from "../src/writer-cell/cloud-writer-shard.ts";
import { git, initRepo as initRepo_2, ownerBinding, write } from "./doc-sync-slice-a.fixtures.ts";
import { allowOwner, cloudOwner, cloudRequest, seedCloudTask } from "./fixtures/cloud-writer-shard.fixture.ts";
import {
  fakeReplicationCenter,
  fleetReplicationFixture,
  queryPlanRows,
  replicationNodes,
  seedCenterData,
  sqliteObjects,
} from "./fleet-replication.fixture.ts";
import { revokeTestPolicyActions, signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { initRepo as initRepo_1 } from "./migration-import.fixtures.ts";
import { openBootstrappedRepoCell as openRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";

// --- Original host: cloud-writer-shard.integration.test.ts ---
describe("cloud-writer-shard", () => {
  const initRepo = initRepo_1;
  const repoId = "cloud-writer";
  const source = { kind: "node", nodeId: "cloud-writer-a" } as const;
  type Backend = "sqlite";

  async function withCloudRepository(
    _backend: Backend,
    run: (input: {
      readonly repository: (fence: WriterEpochFenceDescriptor) => CloudWriterRepository;
      readonly acquire: (holderId: string) => WriterEpochFenceDescriptor;
      readonly head: () => number;
      readonly taskIds: readonly [string, string];
    }) => Promise<void>,
  ): Promise<void> {
    await withTempStoreAsync(async (root) => {
      const rootDir = path.join(root, "seed"),
        stateRoot = path.join(root, "state");
      initRepo(rootDir);
      mkdirSync(stateRoot, { recursive: true });
      const store = makeTaskEventStore({ repoId, rootDir }),
        taskIds = ["task_cloud_one", "task_cloud_two"] as const;
      seedCloudTask(store, rootDir, taskIds[0], "Cloud task");
      // Work owners append progress without a lease, so the cloud progress route needs no edge-held execution.
      seedCloudTask(store, rootDir, taskIds[1], "Cloud work", "work");
      const projection = makeTaskProjection({ rootDir, eventStore: store });
      projection.rebuild();
      const authorities: { close: () => void }[] = [];
      try {
        await run({
          repository: (fence) => ({
            store,
            projection,
            withAppendFence: (operation) => withWriterEpochFenceDescriptor(fence, operation),
          }),
          acquire: (holderId) => {
            const authority = openPersistentWriterEpoch({ stateRoot, holderId });
            authorities.push(authority);
            const lease = authority.acquire(repoId);
            return {
              schema: "harness-writer-epoch-fence/v1",
              stateRoot,
              repoId,
              epoch: lease.epoch,
              holderId: lease.holderId,
            };
          },
          head: () => store.readHead()?.revision ?? 0,
          taskIds,
        });
      } finally {
        for (const authority of authorities) authority.close();
        projection.close();
        await store.drain();
      }
    });
  }

  function amend(taskId: string, title: string) {
    return { kind: "task-amend", taskId, patches: [{ field: "title", value: title }] };
  }

  function shardSuite(backend: Backend): void {
    test(`${backend}: a capability for another task cannot reach the synchronous or native append`, async () => {
      await withCloudRepository(backend, async ({ repository, acquire, head, taskIds }) => {
        const base = repository(acquire("shard-scope")),
          subject = `task/${taskIds[0]}` as const,
          authorizer = {
            authorizeRepositoryWrite: async () => ({
              outcome: "allowed" as const,
              actor: cloudOwner,
              authorizationDecision: {
                policyRef: "test-policy@1",
                actor: cloudOwner,
                subject,
                bindingsUsed: [],
                outcome: "allowed" as const,
                reasonCodes: [],
                nextActions: [],
                evaluatedAtCut: `canonical:${head()}`,
              },
            }),
          };
        let nativeCommits = 0;
        const native: NonNullable<CloudWriterRepository["native"]> = {
          withFence: (operation) => operation(),
          commit: async (bundle) => {
            nativeCommits++;
            base.store.append(bundle);
          },
        };
        for (const writer of [base, { ...base, native }]) {
          const shard = createCloudWriterShard({
            repositories: new Map([[repoId, writer]]),
            authorizer,
            source,
            maxInFlight: 1,
          });
          const before = head();
          const denied = await shard.handle(
            cloudRequest(
              repoId,
              { ...amend(taskIds[1], "Wrong target"), entityRef: subject },
              { idempotencyKey: "wrong-target" },
            ),
          );
          assert.equal(denied.status, 422, await denied.clone().text());
          assert.equal((await denied.json()).error.code, "authorization_scope_mismatch");
          assert.equal(head(), before);
          assert.equal(nativeCommits, 0);
        }
      });
    });

    test(`${backend}: an idempotency key replays the accepted receipt without appending again`, async () => {
      await withCloudRepository(backend, async ({ repository, acquire, head, taskIds }) => {
        const published: CloudOutboxRecord[] = [];
        const shard = createCloudWriterShard({
          repositories: new Map([[repoId, repository(acquire("shard-a"))]]),
          authorizer: allowOwner,
          source,
          maxInFlight: 4,
          publish: async (record) => {
            published.push(record);
          },
        });
        const before = head();
        const first = await shard.handle(
          cloudRequest(repoId, amend(taskIds[0], "Cloud renamed"), { idempotencyKey: "k-1" }),
        );
        assert.equal(first.status, 200, await first.clone().text());
        const accepted = (await first.json()) as { receipt: { opId: string; revision: number }; replayed: boolean };
        assert.equal(accepted.replayed, false);
        assert.equal(head(), before + 1);
        assert.deepEqual(published, [], "the outbox publishes after the response, outside the write turn");

        const retry = await shard.handle(
          cloudRequest(repoId, amend(taskIds[0], "Cloud renamed"), { idempotencyKey: "k-1" }),
        );
        assert.equal(retry.status, 200);
        assert.equal(retry.headers.get("idempotent-replay"), "true");
        const replayed = (await retry.json()) as typeof accepted;
        assert.deepEqual(replayed.receipt, accepted.receipt);
        assert.equal(replayed.replayed, true);
        assert.equal(head(), before + 1, "a replay appends no event");

        const reused = await shard.handle(cloudRequest(repoId, amend(taskIds[1], "Other"), { idempotencyKey: "k-1" }));
        assert.equal(reused.status, 409);
        assert.deepEqual(await reused.json(), { error: { code: "idempotency_key_reused" } });
        assert.equal(head(), before + 1);

        await shard.drain();
        assert.deepEqual(
          published.map(({ repoId: repository, opId, revision }) => ({ repository, opId, revision })),
          [{ repository: repoId, opId: accepted.receipt.opId, revision: accepted.receipt.revision }],
        );
      });
    });

    test(`${backend}: a stale shard is refused once a successor raises the writer epoch`, async () => {
      await withCloudRepository(backend, async ({ repository, acquire, head, taskIds }) => {
        const stale = createCloudWriterShard({
          repositories: new Map([[repoId, repository(acquire("shard-a"))]]),
          authorizer: allowOwner,
          source,
          maxInFlight: 4,
        });
        const accepted = await stale.handle(
          cloudRequest(repoId, amend(taskIds[0], "Before takeover"), { idempotencyKey: "a-1" }),
        );
        assert.equal(accepted.status, 200, await accepted.clone().text());
        const successor = createCloudWriterShard({
          repositories: new Map([[repoId, repository(acquire("shard-b"))]]),
          authorizer: allowOwner,
          source: { kind: "node", nodeId: "cloud-writer-b" },
          maxInFlight: 4,
        });
        const before = head();
        const late = await stale.handle(
          cloudRequest(repoId, amend(taskIds[1], "Late write"), { idempotencyKey: "a-2" }),
        );
        assert.equal(late.status, 409);
        assert.deepEqual(await late.json(), { error: { code: "writer_epoch_stale" } });
        assert.equal(head(), before, "the stale writer appended nothing");
        const fenced = await stale.handle(cloudRequest(repoId, amend(taskIds[1], "Retry"), { idempotencyKey: "a-3" }));
        assert.equal(fenced.status, 409, "a fenced shard keeps refusing without touching the ledger");
        const owned = await successor.handle(
          cloudRequest(repoId, amend(taskIds[1], "Successor write"), { idempotencyKey: "b-1" }),
        );
        assert.equal(owned.status, 200, await owned.clone().text());
        assert.equal(head(), before + 1);
      });
    });

    test(`${backend}: progress append, overload shedding and outbox failure isolation`, async () => {
      await withCloudRepository(backend, async ({ repository, acquire, head, taskIds }) => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
          }),
          errors: unknown[] = [];
        const shard = createCloudWriterShard({
          repositories: new Map([[repoId, repository(acquire("shard-a"))]]),
          authorizer: {
            authorizeRepositoryWrite: async (input) => {
              if (input.token === "token-slow") await gate;
              return allowOwner.authorizeRepositoryWrite();
            },
          },
          source,
          maxInFlight: 1,
          publish: async () => {
            throw Object.assign(new Error("outbox offline"), { code: "outbox_unavailable" });
          },
          onError: (error) => errors.push(error),
        });
        const slow = shard.handle(
          cloudRequest(repoId, amend(taskIds[0], "Slow"), { idempotencyKey: "slow-1", token: "token-slow" }),
        );
        const shed = await shard.handle(cloudRequest(repoId, amend(taskIds[1], "Shed"), { idempotencyKey: "shed-1" }));
        assert.equal(shed.status, 429);
        assert.equal(shed.headers.get("retry-after"), "1");
        release();
        assert.equal((await slow).status, 200);

        const before = head();
        const progress = await shard.handle(
          cloudRequest(
            repoId,
            {
              kind: "task-progress-append",
              taskId: taskIds[1],
              text: "Cloud progress",
            },
            { idempotencyKey: "progress-1" },
          ),
        );
        assert.equal(
          progress.status,
          200,
          `${await progress.clone().text()} ${errors.map((error) => (error instanceof Error ? error.stack : String(error))).join("\n")}`,
        );
        const body = (await progress.json()) as { receipt: { eventType: string; taskId: string } };
        assert.equal(body.receipt.taskId, taskIds[1]);
        assert.equal(head(), before + 1);
        await shard.drain();
        assert.equal(errors.length, 2, "outbox failures are reported, never turned into write failures");

        const missing = await shard.handle(cloudRequest(repoId, amend(taskIds[0], "x")));
        assert.equal(missing.status, 400);
        const unsupported = await shard.handle(
          cloudRequest(repoId, { kind: "task-supersede", taskId: taskIds[0] }, { idempotencyKey: "u-1" }),
        );
        assert.equal(unsupported.status, 400);
      });
    });

    test(`${backend}: idempotency key rejects same-task payload or kind drift with 409 including across shard restart`, async () => {
      await withCloudRepository(backend, async ({ repository, acquire, head, taskIds }) => {
        const repo = repository(acquire("shard-idem"));
        const makeShard = () =>
          createCloudWriterShard({
            repositories: new Map([[repoId, repo]]),
            authorizer: allowOwner,
            source,
            maxInFlight: 4,
          });
        const shard = makeShard();
        const before = head();

        const amendRes = await shard.handle(
          cloudRequest(repoId, amend(taskIds[0], "Title A"), { idempotencyKey: "same-task-amend" }),
        );
        assert.equal(amendRes.status, 200, await amendRes.clone().text());
        const acceptedAmend = (await amendRes.json()) as {
          receipt: { opId: string; revision: number };
          replayed: boolean;
        };
        assert.equal(head(), before + 1);

        // Exact same payload replays 200 both on same shard and after cold shard restart.
        const exactRetry = await shard.handle(
          cloudRequest(repoId, amend(taskIds[0], "Title A"), { idempotencyKey: "same-task-amend" }),
        );
        assert.equal(exactRetry.status, 200);
        assert.equal(exactRetry.headers.get("idempotent-replay"), "true");
        assert.deepEqual(((await exactRetry.json()) as typeof acceptedAmend).receipt, acceptedAmend.receipt);

        const coldShard = makeShard();
        const coldRetry = await coldShard.handle(
          cloudRequest(repoId, amend(taskIds[0], "Title A"), { idempotencyKey: "same-task-amend" }),
        );
        assert.equal(coldRetry.status, 200);
        assert.equal(coldRetry.headers.get("idempotent-replay"), "true");
        assert.deepEqual(((await coldRetry.json()) as typeof acceptedAmend).receipt, acceptedAmend.receipt);

        // Same taskId + same idempotencyKey with different patches/kind/carriedDocumentClaims must fail closed 409.
        for (const drift of [
          amend(taskIds[0], "Title B"),
          { kind: "task-archive", taskId: taskIds[0], reason: "archive instead" },
          { kind: "task-delete", taskId: taskIds[0], mode: "soft", reason: "delete instead" },
          { kind: "task-reopen", taskId: taskIds[0], reason: "reopen instead" },
          { kind: "task-release", taskId: taskIds[0], reason: "release instead" },
          { ...amend(taskIds[0], "Title A"), carriedDocumentClaims: [{ path: "tasks/extra.md" }] },
        ]) {
          const sameShardDrift = await shard.handle(cloudRequest(repoId, drift, { idempotencyKey: "same-task-amend" }));
          assert.equal(sameShardDrift.status, 409, `same-shard drift ${JSON.stringify(drift)}`);
          assert.deepEqual(await sameShardDrift.json(), { error: { code: "idempotency_key_reused" } });

          const coldDrift = await coldShard.handle(cloudRequest(repoId, drift, { idempotencyKey: "same-task-amend" }));
          assert.equal(coldDrift.status, 409, `cold-shard drift ${JSON.stringify(drift)}`);
          assert.deepEqual(await coldDrift.json(), { error: { code: "idempotency_key_reused" } });
        }

        // Same-task progress append with different text or carriedDocumentClaims must also return 409.
        const progressRes = await shard.handle(
          cloudRequest(
            repoId,
            { kind: "task-progress-append", taskId: taskIds[1], text: "Progress A" },
            { idempotencyKey: "same-task-progress" },
          ),
        );
        assert.equal(progressRes.status, 200, await progressRes.clone().text());
        const progressRetry = await coldShard.handle(
          cloudRequest(
            repoId,
            { kind: "task-progress-append", taskId: taskIds[1], text: "Progress A" },
            { idempotencyKey: "same-task-progress" },
          ),
        );
        assert.equal(progressRetry.status, 200);
        assert.equal(progressRetry.headers.get("idempotent-replay"), "true");

        for (const progressDrift of [
          { kind: "task-progress-append", taskId: taskIds[1], text: "Progress B" },
          {
            kind: "task-progress-append",
            taskId: taskIds[1],
            text: "Progress A",
            carriedDocumentClaims: [{ path: "tasks/extra.md" }],
          },
        ]) {
          const res = await coldShard.handle(
            cloudRequest(repoId, progressDrift, { idempotencyKey: "same-task-progress" }),
          );
          assert.equal(res.status, 409, `progress drift ${JSON.stringify(progressDrift)}`);
          assert.deepEqual(await res.json(), { error: { code: "idempotency_key_reused" } });
        }

        // Archive with different reason under same idempotencyKey must return 409.
        const archiveRes = await shard.handle(
          cloudRequest(
            repoId,
            { kind: "task-archive", taskId: taskIds[0], reason: "done-v1" },
            { idempotencyKey: "same-task-archive" },
          ),
        );
        assert.equal(archiveRes.status, 200, await archiveRes.clone().text());
        const archiveDrift = await coldShard.handle(
          cloudRequest(
            repoId,
            { kind: "task-archive", taskId: taskIds[0], reason: "done-v2" },
            { idempotencyKey: "same-task-archive" },
          ),
        );
        assert.equal(archiveDrift.status, 409);
        assert.deepEqual(await archiveDrift.json(), { error: { code: "idempotency_key_reused" } });
        assert.equal(head(), before + 3);
      });
    });

    test(`${backend}: parentTaskId amend reads real projected task ids and expectedRevision enforces optimistic concurrency`, async () => {
      await withCloudRepository(backend, async ({ repository, acquire, head, taskIds }) => {
        const repo = repository(acquire("shard-rev"));
        const shard = createCloudWriterShard({
          repositories: new Map([[repoId, repo]]),
          authorizer: allowOwner,
          source,
          maxInFlight: 4,
        });

        const initialRevision = repo.projection.read(taskIds[0]).snapshot.revision;
        assert.ok(initialRevision > 0);

        // Existing parentTaskId succeeds and updates projection metadata.
        const reparent = await shard.handle(
          cloudRequest(
            repoId,
            {
              kind: "task-amend",
              taskId: taskIds[0],
              expectedRevision: initialRevision,
              patches: [{ field: "parentTaskId", value: taskIds[1] }],
            },
            { idempotencyKey: "reparent-ok" },
          ),
        );
        assert.equal(reparent.status, 200, await reparent.clone().text());
        const reparentBody = (await reparent.json()) as { receipt: { revision: number }; replayed: boolean };
        assert.equal(reparentBody.replayed, false);
        assert.equal(repo.projection.read(taskIds[0]).snapshot.task?.metadata?.parentTaskId, taskIds[1]);

        // Exact retry with the original expectedRevision replays 200 even though the task revision advanced.
        const reparentRetry = await shard.handle(
          cloudRequest(
            repoId,
            {
              kind: "task-amend",
              taskId: taskIds[0],
              expectedRevision: initialRevision,
              patches: [{ field: "parentTaskId", value: taskIds[1] }],
            },
            { idempotencyKey: "reparent-ok" },
          ),
        );
        assert.equal(reparentRetry.status, 200, await reparentRetry.clone().text());
        assert.equal(reparentRetry.headers.get("idempotent-replay"), "true");

        // Non-existent parentTaskId still fails with 422 parent_not_found.
        const missingParent = await shard.handle(
          cloudRequest(
            repoId,
            {
              kind: "task-amend",
              taskId: taskIds[0],
              patches: [{ field: "parentTaskId", value: "task_missing_parent" }],
            },
            { idempotencyKey: "reparent-missing" },
          ),
        );
        assert.equal(missingParent.status, 422);
        assert.equal(((await missingParent.json()) as { error: { code: string } }).error.code, "parent_not_found");

        // Stale expectedRevision fails closed with 409 revision_conflict and appends nothing.
        const headBeforeStale = head();
        const stale = await shard.handle(
          cloudRequest(
            repoId,
            {
              ...amend(taskIds[0], "Stale write"),
              expectedRevision: initialRevision,
            },
            { idempotencyKey: "stale-rev-1" },
          ),
        );
        assert.equal(stale.status, 409, await stale.clone().text());
        assert.equal(((await stale.json()) as { error: { code: string } }).error.code, "revision_conflict");
        assert.equal(head(), headBeforeStale);

        // Invalid expectedRevision syntax fails with 400 invalid_command.
        const badRev = await shard.handle(
          cloudRequest(
            repoId,
            {
              ...amend(taskIds[0], "Bad rev"),
              expectedRevision: -1,
            },
            { idempotencyKey: "bad-rev-1" },
          ),
        );
        assert.equal(badRev.status, 400);
        assert.equal(((await badRev.json()) as { error: { code: string } }).error.code, "invalid_command");

        // Matching current expectedRevision succeeds.
        const currentRevision = repo.projection.read(taskIds[0]).snapshot.revision;
        const fresh = await shard.handle(
          cloudRequest(
            repoId,
            {
              ...amend(taskIds[0], "Fresh write"),
              expectedRevision: currentRevision,
            },
            { idempotencyKey: "fresh-rev-1" },
          ),
        );
        assert.equal(fresh.status, 200, await fresh.clone().text());
        assert.equal(head(), headBeforeStale + 1);
      });
    });
  }

  shardSuite("sqlite");

  test("postgres: openPgCloudWriterRepository enforces PG writer-epoch preemption, idempotency, progress and outbox without SQLite", async () => {
    const fixture = await pgRuntimeFixture();
    const seedDir = path.join(fixture.root, "seed");
    const stateRoot = path.join(fixture.root, "state");
    initRepo(seedDir);
    mkdirSync(stateRoot, { recursive: true });
    const storage = {
      backend: "postgres" as const,
      connectionString: fixture.connectionString,
      authorityConnectionString: fixture.managementConnectionString,
      scope: { tenantId: "tenant", projectId: "cloud-writer-pg", readers: [], policyEpoch: 1 },
    };
    let repoA: ReturnType<typeof openPgCloudWriterRepository> | undefined;
    let repoB: ReturnType<typeof openPgCloudWriterRepository> | undefined;
    try {
      repoA = openPgCloudWriterRepository({ repoId, storage, stateRoot, holderId: "pg-shard-a" });
      const taskIds = ["task_pg_one", "task_pg_two"] as const;
      repoA.withAppendFence(() => {
        seedCloudTask(repoA!.store, seedDir, taskIds[0], "PG cloud task");
        seedCloudTask(repoA!.store, seedDir, taskIds[1], "PG cloud work", "work");
      });
      repoA.projection.catchUp?.();

      const published: CloudOutboxRecord[] = [];
      const shardA = createCloudWriterShard({
        repositories: new Map([[repoId, repoA]]),
        authorizer: allowOwner,
        source,
        maxInFlight: 2,
        publish: async (record) => {
          published.push(record);
        },
      });

      const before = repoA.store.readHead()?.revision ?? 0;
      const first = await shardA.handle(
        cloudRequest(repoId, amend(taskIds[0], "PG renamed"), { idempotencyKey: "pg-k1" }),
      );
      assert.equal(first.status, 200, await first.clone().text());
      const accepted = (await first.json()) as { receipt: { opId: string; revision: number }; replayed: boolean };
      assert.equal(accepted.replayed, false);
      assert.equal(repoA.store.readHead()?.revision ?? 0, before + 1);
      assert.deepEqual(published, []);

      const replay = await shardA.handle(
        cloudRequest(repoId, amend(taskIds[0], "PG renamed"), { idempotencyKey: "pg-k1" }),
      );
      assert.equal(replay.status, 200);
      assert.equal(replay.headers.get("idempotent-replay"), "true");
      assert.deepEqual(((await replay.json()) as typeof accepted).receipt, accepted.receipt);
      assert.equal(repoA.store.readHead()?.revision ?? 0, before + 1);

      const conflict = await shardA.handle(
        cloudRequest(repoId, amend(taskIds[1], "Other"), { idempotencyKey: "pg-k1" }),
      );
      assert.equal(conflict.status, 409);
      assert.deepEqual(await conflict.json(), { error: { code: "idempotency_key_reused" } });

      const sameTaskDrift = await shardA.handle(
        cloudRequest(repoId, amend(taskIds[0], "PG renamed differently"), { idempotencyKey: "pg-k1" }),
      );
      assert.equal(sameTaskDrift.status, 409);
      assert.deepEqual(await sameTaskDrift.json(), { error: { code: "idempotency_key_reused" } });

      const pgRevision = repoA.projection.read(taskIds[0]).snapshot.revision;
      const pgStale = await shardA.handle(
        cloudRequest(
          repoId,
          { ...amend(taskIds[0], "PG stale"), expectedRevision: pgRevision - 1 },
          { idempotencyKey: "pg-stale-rev" },
        ),
      );
      assert.equal(pgStale.status, 409);
      assert.equal(((await pgStale.json()) as { error: { code: string } }).error.code, "revision_conflict");

      const pgReparent = await shardA.handle(
        cloudRequest(
          repoId,
          {
            kind: "task-amend",
            taskId: taskIds[0],
            expectedRevision: pgRevision,
            patches: [{ field: "parentTaskId", value: taskIds[1] }],
          },
          { idempotencyKey: "pg-reparent" },
        ),
      );
      assert.equal(pgReparent.status, 200, await pgReparent.clone().text());
      assert.equal(repoA.projection.read(taskIds[0]).snapshot.task?.metadata?.parentTaskId, taskIds[1]);

      const progress = await shardA.handle(
        cloudRequest(
          repoId,
          { kind: "task-progress-append", taskId: taskIds[1], text: "PG progress" },
          { idempotencyKey: "pg-p1" },
        ),
      );
      assert.equal(progress.status, 200, await progress.clone().text());
      assert.equal(repoA.store.readHead()?.revision ?? 0, before + 3);

      await shardA.drain();
      assert.equal(published.length, 3);

      // A successor shard opens the same repository on PostgreSQL and raises the writer epoch.
      repoB = openPgCloudWriterRepository({ repoId, storage, stateRoot, holderId: "pg-shard-b" });
      assert.ok(repoB.fence.epoch > repoA.fence.epoch, "successor must hold a strictly higher PG writer epoch");
      const shardB = createCloudWriterShard({
        repositories: new Map([[repoId, repoB]]),
        authorizer: allowOwner,
        source: { kind: "node", nodeId: "cloud-writer-b" },
        maxInFlight: 2,
      });

      const headBeforePreempt = repoB.store.readHead()?.revision ?? 0;
      const staleWrite = await shardA.handle(
        cloudRequest(repoId, amend(taskIds[0], "Stale PG write"), { idempotencyKey: "pg-stale-1" }),
      );
      assert.equal(staleWrite.status, 409);
      assert.deepEqual(await staleWrite.json(), { error: { code: "writer_epoch_stale" } });
      assert.equal(repoB.store.readHead()?.revision ?? 0, headBeforePreempt);

      const fencedWrite = await shardA.handle(
        cloudRequest(repoId, amend(taskIds[0], "Fenced PG retry"), { idempotencyKey: "pg-stale-2" }),
      );
      assert.equal(fencedWrite.status, 409);
      assert.deepEqual(await fencedWrite.json(), { error: { code: "writer_epoch_stale" } });

      const successorWrite = await shardB.handle(
        cloudRequest(repoId, amend(taskIds[0], "Successor PG write"), { idempotencyKey: "pg-b-1" }),
      );
      assert.equal(successorWrite.status, 200, await successorWrite.clone().text());
      assert.equal(repoB.store.readHead()?.revision ?? 0, headBeforePreempt + 1);

      assert.deepEqual(
        readdirSync(stateRoot, { recursive: true })
          .map(String)
          .filter((name) => /\.sqlite(?:$|-)/u.test(name)),
        [],
        "PG cloud writer shard must not create SQLite epoch or ledger files",
      );
    } finally {
      await repoA?.close();
      await repoB?.close();
      await fixture.pool.end();
      await fixture.close();
    }
  });
});
// --- Consolidated from cloud-writer-native-concurrency.test.ts ---
describe("cloud-writer-native-concurrency", () => {
  const initRepo = initRepo_1;
  test("a slow PostgreSQL commit on one repository does not block another repository", async () => {
    await withTempStoreAsync(async (root) => {
      const source = { kind: "node", nodeId: "cloud-writer-a" } as const;
      let releaseSlow: (() => void) | undefined;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      let slowWaiting = false;
      let slowFinished = false;
      const repositories = new Map<string, CloudWriterRepository>();
      for (const repoId of ["repo-slow", "repo-fast"]) {
        const rootDir = path.join(root, repoId);
        initRepo(rootDir);
        mkdirSync(rootDir, { recursive: true });
        const store = makeTaskEventStore({ repoId, rootDir });
        const taskId = `task_${repoId}`;
        seedCloudTask(store, rootDir, taskId, "Cloud task");
        const projection = makeTaskProjection({ rootDir, eventStore: store });
        projection.rebuild();
        const repository: CloudWriterRepository = {
          store,
          projection,
          withAppendFence: (operation) => operation(),
          native: {
            withFence: (operation) => operation(),
            commit: async (bundle: CanonicalWriteBundle) => {
              if (repoId === "repo-slow") {
                slowWaiting = true;
                await slowGate;
                slowFinished = true;
              }
              store.append(bundle);
            },
          },
        };
        repositories.set(repoId, repository);
      }
      const shard = createCloudWriterShard({
        repositories,
        authorizer: allowOwner,
        source,
        maxInFlight: 2,
      });
      const slow = shard.handle(
        cloudRequest(
          "repo-slow",
          { kind: "task-amend", taskId: "task_repo-slow", patches: [{ field: "title", value: "Slow" }] },
          {
            idempotencyKey: "slow-1",
          },
        ),
      );
      const fast = await shard.handle(
        cloudRequest(
          "repo-fast",
          { kind: "task-amend", taskId: "task_repo-fast", patches: [{ field: "title", value: "Fast" }] },
          {
            idempotencyKey: "fast-1",
          },
        ),
      );
      assert.equal(fast.status, 200, await fast.clone().text());
      assert.equal(slowWaiting, true);
      assert.equal(slowFinished, false);
      releaseSlow?.();
      const slowResponse = await slow;
      assert.equal(slowResponse.status, 200, await slowResponse.clone().text());
      assert.equal(slowFinished, true);
      for (const repository of repositories.values()) {
        repository.projection.close();
        await repository.store.drain?.();
      }
    });
  });

  test("a failed slow native commit does not clobber concurrent accepted fingerprints or leak its own", async () => {
    await withTempStoreAsync(async (root) => {
      const source = { kind: "node", nodeId: "cloud-writer-a" } as const;
      let failSlow: ((reason: Error) => void) | undefined;
      const slowGate = new Promise<void>((_, reject) => {
        failSlow = reject;
      });
      let slowWaiting = false;
      let shouldFailSlow = true;
      const repositories = new Map<string, CloudWriterRepository>();
      for (const repoId of ["repo-a", "repo-b"]) {
        const rootDir = path.join(root, repoId);
        initRepo(rootDir);
        mkdirSync(rootDir, { recursive: true });
        const store = makeTaskEventStore({ repoId, rootDir });
        const taskId = `task_${repoId}`;
        seedCloudTask(store, rootDir, taskId, "Cloud task");
        const projection = makeTaskProjection({ rootDir, eventStore: store });
        projection.rebuild();
        const repository: CloudWriterRepository = {
          store,
          projection,
          withAppendFence: (operation) => operation(),
          native: {
            withFence: (operation) => operation(),
            commit: async (bundle: CanonicalWriteBundle) => {
              if (repoId === "repo-a" && shouldFailSlow) {
                slowWaiting = true;
                await slowGate;
              }
              store.append(bundle);
            },
          },
        };
        repositories.set(repoId, repository);
      }
      const shard = createCloudWriterShard({
        repositories,
        authorizer: allowOwner,
        source,
        maxInFlight: 2,
      });

      const slowA = shard.handle(
        cloudRequest(
          "repo-a",
          { kind: "task-amend", taskId: "task_repo-a", patches: [{ field: "title", value: "Slow A" }] },
          { idempotencyKey: "op-a" },
        ),
      );
      const fastB = await shard.handle(
        cloudRequest(
          "repo-b",
          { kind: "task-amend", taskId: "task_repo-b", patches: [{ field: "title", value: "Fast B" }] },
          { idempotencyKey: "op-b" },
        ),
      );
      assert.equal(fastB.status, 200, await fastB.clone().text());
      assert.equal(slowWaiting, true);

      failSlow?.(new Error("simulated SyncRep commit failure"));
      const failedA = await slowA;
      assert.equal(failedA.status, 500, await failedA.clone().text());

      // Exact replay of op-b must still return the cached idempotent receipt.
      const replayB = await shard.handle(
        cloudRequest(
          "repo-b",
          { kind: "task-amend", taskId: "task_repo-b", patches: [{ field: "title", value: "Fast B" }] },
          { idempotencyKey: "op-b" },
        ),
      );
      assert.equal(replayB.status, 200, await replayB.clone().text());
      assert.equal(replayB.headers.get("idempotent-replay"), "true");

      // A whitespace-padded variant of op-b only fails when acceptedFingerprints still holds op-b.
      const alteredReplayB = await shard.handle(
        cloudRequest(
          "repo-b",
          { kind: "task-amend", taskId: "task_repo-b", patches: [{ field: "title", value: " Fast B " }] },
          { idempotencyKey: "op-b" },
        ),
      );
      assert.equal(alteredReplayB.status, 409, await alteredReplayB.clone().text());
      assert.equal(
        ((await alteredReplayB.json()) as { readonly error: { readonly code: string } }).error.code,
        "idempotency_key_reused",
      );

      // Retrying op-a with a new payload succeeds cleanly because the failed attempt never leaked its fingerprint.
      shouldFailSlow = false;
      const retryA = await shard.handle(
        cloudRequest(
          "repo-a",
          { kind: "task-amend", taskId: "task_repo-a", patches: [{ field: "title", value: "Recovered A" }] },
          { idempotencyKey: "op-a" },
        ),
      );
      assert.equal(retryA.status, 200, await retryA.clone().text());
      assert.equal(retryA.headers.get("idempotent-replay"), null);

      // And the newly committed op-a fingerprint is now active.
      const alteredReplayA = await shard.handle(
        cloudRequest(
          "repo-a",
          { kind: "task-amend", taskId: "task_repo-a", patches: [{ field: "title", value: " Recovered A " }] },
          { idempotencyKey: "op-a" },
        ),
      );
      assert.equal(alteredReplayA.status, 409, await alteredReplayA.clone().text());

      for (const repository of repositories.values()) {
        repository.projection.close();
        await repository.store.drain?.();
      }
    });
  });
});
// --- Consolidated from basebackup.integration.test.ts ---
describe("basebackup", () => {
  const seededTask = { taskId: "task_backup0000000000000000000001", executionId: "exe_backup", title: "Backup N/S" };
  let pressureCounter = 0;
  const createPressure = (): string => `task_wp${String(++pressureCounter).padStart(6, "0")}00000000000000000000`;

  test(
    "basebackup freezes one N/S while writes continue and the stream resumes strictly after it",
    { timeout: 120_000 },
    async (t) => {
      const fixture = await fleetReplicationFixture(t);
      await seedCenterData(fixture, seededTask);
      await fixture.openCenter();
      // Writes keep landing on the single write queue while the package is being built and shipped.
      const edge = fixture.startEdge("edge-one");
      const header = await edge.waitForEvent("backup-header"),
        installed = await edge.waitForEvent("installed");
      const writesUnderBackup = (async () => {
        for (let index = 0; index < 4; index += 1) {
          const appended = await fixture.centerRun({
            kind: "task-create",
            taskId: createPressure(),
            title: "write pressure",
          });
          assert.equal(appended.outcome, "applied", JSON.stringify(appended));
        }
      })();
      assert.equal(typeof header.position.revision, "number");
      assert.ok((header.position.revision as number) >= 1, "the backup must cover at least the seeded events");
      assert.equal(
        installed.position.revision,
        header.position.revision,
        "the installed mirror reports the package revision",
      );
      assert.equal(
        installed.position.sequence,
        header.position.sequence,
        "the installed mirror reports the package commit sequence",
      );
      // The mirror ledger at install time already holds exactly the packaged event revisions —
      // a whole-file backup, not a rebuild that would converge only after replay.
      const mirrorLedger = new DatabaseSync(String(installed.ledgerPath), { readOnly: true });
      try {
        mirrorLedger.exec("PRAGMA busy_timeout=5000");
        const row = mirrorLedger.prepare("SELECT COALESCE(MAX(revision), 0) AS head FROM event").get() as {
          head: number;
        };
        assert.equal(row.head, header.position.revision, "mirror ledger head equals the frozen N");
        assert.equal(
          (mirrorLedger.prepare("SELECT COUNT(*) AS rows_ FROM command_outcome").get() as { rows_: number }).rows_ > 0,
          true,
          "the package carries committed outcomes, not only events",
        );
        // dec_AAEC26DBB6F23BDF80876ABB2C CH2: basebackup retains a bounded replication_log window
        // (up to DEFAULT_REPLICA_LOG_WINDOW_COMMITS commits) ending at the packaged cut anchor so
        // promotable replicas can serve lagging edges without basebackup after planned Switchover.
        const sequences = mirrorLedger
          .prepare("SELECT sequence FROM replication_log ORDER BY sequence")
          .all()
          .map((row) => Number((row as { sequence: number }).sequence));
        assert.equal(
          sequences.at(-1),
          header.position.sequence,
          "the copied replica log ends at the packaged cut anchor",
        );
        assert.ok(
          sequences.length >= 1 && sequences.length <= DEFAULT_REPLICA_LOG_WINDOW_COMMITS + 1,
          `the copied replica log stays within the bounded window (rows=${sequences.length})`,
        );
        assert.ok(
          sequences[0]! >= Math.max(0, Number(header.position.sequence) - DEFAULT_REPLICA_LOG_WINDOW_COMMITS),
          `the copied replica log floor stays within the bounded window (floor=${sequences[0]}, head=${header.position.sequence})`,
        );
        assert.equal(
          sequences.at(-1)! - sequences[0]! + 1,
          sequences.length,
          "the copied replica log window is contiguous",
        );
      } finally {
        mirrorLedger.close();
      }
      // First stream record after the backup starts past the backup position: no historical replay.
      const firstApplied = await edge.waitForEvent("applied");
      assert.ok(
        (firstApplied.position.sequence as number) > (installed.position.sequence as number),
        `stream resumed after the backup position (first=${firstApplied.position.sequence}, backup=${installed.position.sequence})`,
      );
      await writesUnderBackup;
    },
  );

  test(
    "a corrupted or truncated package is rejected whole and no generation becomes readable",
    { timeout: 120_000 },
    async (t) => {
      const fixture = await fleetReplicationFixture(t);
      const packageBytes = Buffer.alloc(4096, 7);
      const servePackage = (send: (frame: Record<string, unknown>) => void, corrupt: boolean, truncate: boolean) => {
        // The backup frame always tells the truth about the intended package; corruption and
        // truncation happen to the bytes on the wire, exactly the network/staging damage the
        // whole-archive digest exists to catch (the center's write boundary cannot see these).
        const sha256 = createHash("sha256").update(packageBytes).digest("hex");
        send({
          type: "replica.backup",
          metadata: {
            schema: "fleet-basebackup/v3",
            readerProfile: null,
            repoId: "replica-repo",
            position: { history: "h".repeat(16), sequence: 3, revision: 3 },
            ledgerGeneration: 1,
            projectionSchema: 1,
          },
          size: packageBytes.length,
          sha256,
        });
        const bytesToSend = truncate ? packageBytes.subarray(0, 1024) : corrupt ? Buffer.alloc(4096, 6) : packageBytes;
        for (let offset = 0; offset < bytesToSend.length; offset += 1024) {
          send({
            type: "replica.data",
            offset,
            data: bytesToSend.subarray(offset, offset + 1024).toString("base64"),
          });
        }
        send({ type: "replica.backup.end" });
      };
      for (const [label, corrupt, truncate] of [
        ["corrupted", true, false],
        ["truncated", false, true],
      ] as const) {
        const fake = await fakeReplicationCenter(t, fixture, (frame, send) => {
          if (frame.type === "replica.start") servePackage(send, corrupt, truncate);
        });
        const edge = fixture.startEdge("edge-one", { port: fake.port });
        const failure = await edge.waitForEvent("error");
        t.diagnostic(`${label} package rejection: ${JSON.stringify(failure)}`);
        const exit = await edge.exited;
        assert.equal(exit.code, 1, `${label} package must fail the receiver, not install`);
        assert.equal(edge.lastEvent("installed"), undefined, `${label} package must not become a readable generation`);
        // 待对齐: current 指针文件名按 replica-generation 落地核对;未发布暂存不是可读状态。
        assert.equal(
          existsSync(path.join(edge.mirrorRoot, "current")),
          false,
          `${label}: no current pointer published`,
        );
        assert.equal(readdirSync(edge.mirrorRoot).length > 0, true, "staging evidence stays inside the mirror root");
      }
    },
  );

  test(
    "three edges share one package for the same N/S and the center keeps answering during transfer",
    { timeout: 180_000 },
    async (t) => {
      const fixture = await fleetReplicationFixture(t);
      await seedCenterData(fixture, seededTask);
      await fixture.openCenter();
      const edges = replicationNodes.map((nodeId) => fixture.startEdge(nodeId));
      const firstHeader = await edges[0]!.waitForEvent("backup-header");
      // While the first package is still in flight the center answers reads and accepts writes.
      const duringTransfer = await fixture.centerRun({
        kind: "task-create",
        taskId: createPressure(),
        title: "write pressure",
      });
      assert.equal(duringTransfer.outcome, "applied", JSON.stringify(duringTransfer));
      const headers = [
          firstHeader,
          await edges[1]!.waitForEvent("backup-header"),
          await edges[2]!.waitForEvent("backup-header"),
        ],
        installs = await Promise.all(edges.map((edge) => edge.waitForEvent("installed")));
      for (const header of headers.slice(1)) {
        assert.equal(header.sha256, firstHeader.sha256, "the same N/S ships the same package bytes");
        assert.equal(header.size, firstHeader.size);
        assert.equal(header.position.revision, firstHeader.position.revision);
        assert.equal(header.position.sequence, firstHeader.position.sequence);
      }
      for (const installed of installs) {
        assert.equal(installed.position.revision, firstHeader.position.revision);
        // The center projection and the installed mirror are the same schema and index set:
        // the shared reader identity the whole design stands on (C1 of dec_9284BD61).
        assert.deepEqual(sqliteObjects(String(installed.projectionPath)), sqliteObjects(fixture.centerReader().path));
        const plan = queryPlanRows(
          String(installed.projectionPath),
          "SELECT task_id FROM event_index WHERE task_id = ?",
          [seededTask.taskId],
        );
        // CEO ruling dispatch_cf9bbeee04109a73b5c1a180 (2026-11-05): adding the member
        // column can select either existing covering index; require the equality SEARCH.
        assert.match(
          plan.map((row) => row.detail).join(" "),
          /SEARCH event_index USING (?:COVERING )?INDEX event_index_task_(?:id|created) \(task_id=\?\)/u,
          "task_id lookups ride the index instead of scanning event_index",
        );
        assert.equal(
          plan.some((row) => /SCAN event_index/u.test(row.detail)),
          false,
        );
      }
      // Convergence: every edge applies the in-flight write from above and reaches the ledger head.
      const headRevision = fixture.eventCount(),
        mirrorHead = (ledgerPath: string): number => {
          const db = new DatabaseSync(ledgerPath, { readOnly: true });
          try {
            db.exec("PRAGMA busy_timeout=5000");
            return (db.prepare("SELECT COALESCE(MAX(revision), 0) AS head FROM event").get() as { head: number }).head;
          } finally {
            db.close();
          }
        };
      await Promise.all(
        installs.map((installed, index) =>
          edges[index]!.waitForWhere(
            () => mirrorHead(String(installed.ledgerPath)) === headRevision,
            `mirror ledger to reach revision ${headRevision}`,
            60_000,
          ),
        ),
      );
    },
  );
});
// --- Consolidated from authored-wal-doc-sync.integration.test.ts ---
describe("authored-wal-doc-sync", () => {
  const initRepo = initRepo_2;
  test("Explicit submission settles an eligible authored edit and status highlights blocked candidates", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-authored-wal-doc-sync-"));
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId: workspaceId("authored-wal-doc-sync"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "authored-wal-doc-sync-daemon",
    });
    const binding = ownerBinding;
    try {
      assert.equal(
        (await cell.run({ kind: "task-create", taskId: "task-authored-wal", title: "Authored WAL" }, binding)).outcome,
        "applied",
      );
      write(rootDir, "context/auto.md", "# Settled by WAL\n");

      const submitted = await cell.run({ kind: "doc-submit", paths: ["context/auto.md"] }, binding);
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      await waitForFixturePublication(cell, submitted.opId, binding);
      assert.equal(git(rootDir, "show", "HEAD:harness/context/auto.md"), "# Settled by WAL");

      write(rootDir, "harness.yaml", "schema: hand-edited\n");
      const status = await cell.run({ kind: "doc-status", paths: ["harness.yaml"] }, binding);
      assert.match(status.summary ?? "", /doc-status: BLOCKED \(1\)/u);
      assert.match(status.summary ?? "", /harness\.yaml\tblocked/u);
    } finally {
      await cell.close();
      assert.equal(git(rootDir, "diff", "--name-only"), "harness/harness.yaml");
      assert.match(git(rootDir, "status", "--porcelain", "--", "harness/harness.yaml"), /^M harness\/harness\.yaml$/mu);
      removeTempRepository(rootDir);
    }
  });

  test("doc status stays clean while the git outbox publication is still pending", async () => {
    // 2026-09-20 defect: the ledger git index lagged one revision behind the outbox publication and
    // doc status reported BLOCKED in that window. The writer now applies its projection in the same
    // synchronous turn as the append and status keys on the projection watermark, never on the git
    // outbox — this read runs deliberately before waitForFixturePublication to keep that true.
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-authored-wal-outbox-window-"));
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId: workspaceId("authored-wal-outbox-window"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "authored-wal-outbox-window-daemon",
    });
    const binding = ownerBinding;
    try {
      assert.equal(
        (await cell.run({ kind: "task-create", taskId: "task-outbox-window", title: "Outbox window" }, binding))
          .outcome,
        "applied",
      );
      write(rootDir, "context/window.md", "# Settled before the outbox\n");

      const submitted = await cell.run({ kind: "doc-submit", paths: ["context/window.md"] }, binding);
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      const status = await cell.run({ kind: "doc-status", paths: ["context/window.md"] }, binding),
        statusRows = JSON.parse((status.evidence ?? "").slice("doc-scan:".length)) as {
          rows: readonly { readonly path: string; readonly state: string; readonly reason?: string }[];
        };
      assert.equal(statusRows.rows.find((row) => row.path === "context/window.md")?.state, "clean");
      assert.doesNotMatch(status.summary ?? "", /BLOCKED/u);
      await waitForFixturePublication(cell, submitted.opId, binding);
      assert.equal(git(rootDir, "show", "HEAD:harness/context/window.md"), "# Settled before the outbox");
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("Explicit submission keeps forbidden and unresolved candidates out of an eligible batch", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-authored-wal-mixed-"));
    initRepo(rootDir);
    const repoId = workspaceId("authored-wal-mixed"),
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "authored-wal-mixed-daemon",
      }),
      binding = ownerBinding;
    try {
      const created = await cell.run({ kind: "task-create", taskId: "task-mixed", title: "Mixed WAL" }, binding);
      assert.equal(created.outcome, "applied");
      await waitForFixturePublication(cell, created.opId, binding);
      await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
        cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
      );
      const unresolved = "context/unresolved.md";
      write(rootDir, unresolved, "---\nowner: canonical\n---\n# Unresolved\n\nbase\n");
      const seeded = await cell.run({ kind: "doc-submit", paths: [unresolved] }, binding);
      assert.equal(seeded.outcome, "applied", JSON.stringify(seeded));
      await waitForHeadBody(rootDir, unresolved, "---\nowner: canonical\n---\n# Unresolved\n\nbase\n");

      write(rootDir, unresolved, "---\nowner: hand-edit\n---\n# Unresolved\n\nbase\n");
      write(rootDir, "context/eligible.md", "# Eligible\n\nsettled in the same WAL cut\n");
      write(rootDir, "harness.yaml", "schema: hand-edited\n");
      const transition = await cell.run(
        { kind: "task-start", taskId: "task-mixed", executionId: "execution-mixed" },
        binding,
      );
      assert.equal(transition.outcome, "applied", JSON.stringify(transition));
      const submitted = await cell.run({ kind: "doc-submit", paths: ["context/eligible.md"] }, binding);
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      await waitForHeadBody(rootDir, "context/eligible.md", "# Eligible\n\nsettled in the same WAL cut\n");

      const status = await cell.run(
          { kind: "doc-status", paths: ["context/eligible.md", unresolved, "harness.yaml"] },
          binding,
        ),
        statusRows = JSON.parse((status.evidence ?? "").slice("doc-scan:".length)) as {
          rows: readonly { readonly path: string; readonly state: string }[];
        };
      assert.equal(statusRows.rows.find((row) => row.path === "context/eligible.md")?.state, "clean");
      assert.equal(statusRows.rows.find((row) => row.path === unresolved)?.state, "blocked");
      assert.equal(statusRows.rows.find((row) => row.path === "harness.yaml")?.state, "blocked");
      assert.match(status.summary ?? "", /doc-status: BLOCKED \(2\)/u);
      assert.equal(
        readFileSync(path.join(rootDir, "harness", unresolved), "utf8"),
        "---\nowner: hand-edit\n---\n# Unresolved\n\nbase\n",
      );
      assert.equal(readFileSync(path.join(rootDir, "harness", "harness.yaml"), "utf8"), "schema: hand-edited\n");
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("a repeated authored write target settles to the latest accepted claim", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-authored-wal-repeat-"));
    initRepo(rootDir);
    const repoId = workspaceId("authored-wal-repeat"),
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "authored-wal-repeat-daemon",
      }),
      binding = ownerBinding,
      logical = "context/repeated.md",
      firstBody = "# Repeated\n\nfirst claim\n",
      latestBody = "# Repeated\n\nlatest claim\n";
    try {
      write(rootDir, logical, firstBody);
      const first = await cell.run({ kind: "doc-submit", paths: [logical] }, binding);
      assert.equal(first.outcome, "applied", JSON.stringify(first));
      write(rootDir, logical, latestBody);
      const second = await cell.run({ kind: "doc-submit", paths: [logical] }, binding);
      assert.equal(second.outcome, "applied", JSON.stringify(second));
      await waitForHeadBody(rootDir, logical, latestBody);
      assert.equal(git(rootDir, "show", `HEAD:harness/${logical}`), latestBody.trim());
      const events = makeTaskEventReader({ repoId, rootDir })
        .read()
        .events.filter((event) => event.schema === "doc-event/v1");
      assert.equal(events.length, 2);
      assert.equal(events.at(-1)?.schema, "doc-event/v1");
      if (events.at(-1)?.schema === "doc-event/v1")
        assert.equal(events.at(-1).payload.changes[0]?.candidate?.sha256, sha256Text(latestBody));
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("closing drains an explicitly submitted authored document", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-authored-wal-close-"));
    initRepo(rootDir);
    const repoId = workspaceId("authored-wal-close"),
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "authored-wal-close-daemon",
      }),
      binding = ownerBinding,
      logical = "context/close-settlement.md",
      body = "# Close settlement\n\nflush before close\n";
    try {
      const created = await cell.run({ kind: "task-create", taskId: "task-close", title: "Close settlement" }, binding);
      assert.equal(created.outcome, "applied");
      await waitForFixturePublication(cell, created.opId, binding);
      await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
        cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
      );
      write(rootDir, logical, body);
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: "task-close", executionId: "execution-close" }, binding)).outcome,
        "applied",
      );
      const submitted = await cell.run({ kind: "doc-submit", paths: [logical] }, binding);
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      await cell.close();
      assert.equal(git(rootDir, "show", `HEAD:harness/${logical}`), body.trim());
      assert.equal(git(rootDir, "diff", "--name-only"), "");
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  function gitHasPath(rootDir: string, target: string): boolean {
    try {
      execFileSync("git", ["-C", rootDir, "cat-file", "-e", `HEAD:${target}`], {
        stdio: "ignore",
      });
      return true;
    } catch {
      return false;
    }
  }

  async function waitForHeadBody(rootDir: string, logical: string, expected: string): Promise<void> {
    await waitForArrival(
      () =>
        gitHasPath(rootDir, `harness/${logical}`) && git(rootDir, "show", `HEAD:harness/${logical}`) === expected.trim()
          ? true
          : null,
      watchDirectoryArrival(path.join(rootDir, ".git")),
    );
    assert.equal(git(rootDir, "show", `HEAD:harness/${logical}`), expected.trim());
  }
});
// --- Consolidated from canonical-event-subscription.integration.test.ts ---
describe("canonical-event-subscription", () => {
  const auth = {
    transportKind: "unix-socket",
    unixSocketOwnerBoundary: {
      ownerUid: process.getuid?.() ?? 0,
      source: "unix-socket-filesystem-owner-boundary",
    },
  } as const;

  type Page = {
    readonly events: readonly CanonicalEventV1[];
    readonly nextAfterRevision: number;
    readonly headRevision: number;
    readonly hasMore: boolean;
    readonly cursor: DaemonEventCursor;
    readonly snapshotHighWatermark: number;
  };

  test(
    "reconnects from a four-part cursor and replays all events written while disconnected",
    { timeout: 120_000 },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-canonical-event-gap-")),
        rootDir = path.join(parent, "repo"),
        userRoot = path.join(parent, "user"),
        repoId = "event-gap-resume",
        open = () => openDaemonHost({ daemonId: "event-gap-resume", userRoot });
      signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
      let host: Awaited<ReturnType<typeof open>> | undefined;
      let rpc: Awaited<ReturnType<typeof connect>> | undefined;
      try {
        host = await open();
        assert.equal(
          (await host.bootstrap({ rootDir, repoId, personId: "owner", displayName: "Owner" }, auth)).outcome,
          "applied",
        );
        rpc = await connect(host, repoId);
        let initial: Page,
          initialCursor = 0;
        do {
          initial = await rpc.page({ afterRevision: initialCursor, limit: 500 });
          initialCursor = initial.nextAfterRevision;
        } while (initial.hasMore);
        const previous = initial.cursor;
        rpc.close();
        rpc = undefined;
        const expected: string[] = [],
          delivered: string[] = [],
          controller = new AbortController();
        const transport = createUnixSocketTransportServer({
          daemonId: repoId,
          socketPath: localUserDaemonEndpoint(userRoot, repoId),
          createProtocolServer: (authContext, emit, connectionId, connectionSignal) =>
            createJsonRpcProtocolServer({
              host: host!,
              build: { commit: null },
              authContext: { ...authContext, connectionSignal },
              emit,
              connectionId,
            }),
        });
        await transport.start();
        try {
          let connections = 0,
            current: Awaited<ReturnType<typeof openDaemonJsonRpcClientAt>>;
          const append = async (index: number) => {
            const receipt = await host!.run(
              repoId,
              { kind: "task-create", taskId: "gap-" + index, title: "Gap " + index },
              auth,
            );
            assert.equal(receipt.outcome, "applied");
            expected.push(receipt.opId);
          };
          await append(0);
          const result = await followDaemonEvents<CanonicalEventV1>({
            cursor: previous,
            signal: controller.signal,
            pageSize: 7,
            connect: async () => {
              connections++;
              if (connections === 2) {
                for (let index = 1; index <= 50; index++) await append(index);
              }
              current = await openUnauthenticatedLocalTestClient(transport.endpoint, ["receipt.data/v1"]);
              return current;
            },
            onEvent: (event, next) => {
              delivered.push(event.opId);
              assert.equal(next.eventSequence, previous.eventSequence + delivered.length);
              if (delivered.length === 1) current.close();
              if (delivered.length === 51) controller.abort();
            },
          });
          assert.equal(result.kind, "stopped");
          assert.equal(connections, 2);
          assert.deepEqual(delivered, expected);
          assert.equal(new Set(delivered.slice(1)).size, 50);
          const receiptClient = await openUnauthenticatedLocalTestClient(transport.endpoint, ["receipt.data/v1"]);
          try {
            const receipt = await receiptClient.request("repo.task.create", {
              repo: { repoId },
              payload: { title: "Structured receipt proof", presetId: "standard-task" },
            });
            assert.equal(receipt.ok, true, JSON.stringify(receipt));
            assert.equal(typeof receipt.evidence, "string");
            assert.equal((receipt.data as { schema?: string } | undefined)?.schema, "receipt-data/v1");
            const mismatch = await receiptClient.request("repo.events.read", {
              repo: { repoId },
              payload: {
                afterRevision: previous.workspaceRevision,
                limit: 1,
                cursor: { ...previous, generation: previous.generation + 1 },
              },
            });
            assert.equal(mismatch.code, "generation_changed", JSON.stringify(mismatch));
          } finally {
            receiptClient.close();
          }
        } finally {
          controller.abort();
          await transport.stop();
        }
      } finally {
        rpc?.close();
        await host?.close();
        removeTempRepository(parent);
      }
    },
  );

  test(
    "canonical event reads resume by revision after restart and wake on a committed write",
    { timeout: 40_000 },
    async (t) => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-canonical-event-subscription-")),
        rootDir = path.join(parent, "repo"),
        userRoot = path.join(parent, "user"),
        repoId = "event-subscription",
        open = () => openDaemonHost({ daemonId: "event-subscription", userRoot });
      signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
      let host: Awaited<ReturnType<typeof open>> | undefined;
      let rpc: Awaited<ReturnType<typeof connect>> | undefined;
      try {
        host = await open();
        assert.equal(
          (await host.bootstrap({ rootDir, repoId, personId: "owner", displayName: "Owner" }, auth)).outcome,
          "applied",
        );
        rpc = await connect(host, repoId);
        const append = async (suffix: string) => {
          const result = await host!.run(
            repoId,
            { kind: "task-create", taskId: `task-${suffix}`, title: suffix },
            auth,
          );
          assert.equal(result.outcome, "applied", JSON.stringify(result));
          return result.opId;
        };
        await append("first");
        await append("second");
        const first = await rpc.page({ afterRevision: 0, limit: 2 });
        assert.equal(first.events.length, 2);
        assert.equal(first.hasMore, true);
        rpc.close();
        await host.close();
        host = await open();
        await host.attachmentsSettled();
        rpc = await connect(host, repoId);
        await append("third");

        const consumed = [...first.events];
        let cursor = first.nextAfterRevision;
        let page: Page;
        do {
          page = await rpc.page({ afterRevision: cursor, limit: 2 });
          assert.ok(page.nextAfterRevision > cursor);
          consumed.push(...page.events);
          cursor = page.nextAfterRevision;
        } while (page.hasMore);
        assert.equal(cursor, page.headRevision);
        const store = makeTaskEventReader({ rootDir, repoId });
        try {
          assert.deepEqual(consumed, store.read().events);
        } finally {
          await store.drain();
        }
        assert.equal(new Set(consumed.map(({ opId }) => opId)).size, consumed.length);
        assert.deepEqual(await rpc.page({ afterRevision: cursor, limit: 500, waitMs: 10 }), {
          schema: "canonical-event-page/v1",
          ok: true,
          repoId,
          cursor: { repoId, generation: page.cursor.generation, workspaceRevision: cursor, eventSequence: cursor },
          snapshotHighWatermark: cursor,
          events: [],
          nextAfterRevision: cursor,
          headRevision: cursor,
          hasMore: false,
        });
        const invalid = await rpc.request({ afterRevision: cursor + 1, limit: 1 });
        assert.equal(invalid?.code, "invalid_cursor", JSON.stringify(invalid));
        for (const payload of [
          { afterRevision: -1, limit: 1 },
          { afterRevision: 0, limit: 0 },
          { afterRevision: 0, limit: 501 },
          { afterRevision: 0, limit: 1, waitMs: 25_001 },
        ])
          assert.equal(
            (await rpc.request(payload))?.code,
            payload.afterRevision < 0 ? "invalid_cursor" : "invalid_request",
          );

        const client = rpc;
        await t.test("a canonical commit wakes the parked read", { timeout: 5_000 }, async () => {
          const started = performance.now();
          const waiting = client.page({ afterRevision: cursor, limit: 2, waitMs: 15_000 });
          // The parked read leaves both the write queue and reader workers available.
          const [, opId] = await Promise.all([client.page({ afterRevision: cursor, limit: 2 }), append("wake")]);
          const wake = await waiting;
          assert.equal(wake.events[0]?.opId, opId);
          console.log(`CANONICAL_EVENT_WAKE_MS ${(performance.now() - started).toFixed(1)}`);
        });

        revokeTestPolicyActions("owner", repoId, ["repository-read"]);
        const denied = await rpc.request({ afterRevision: 0, limit: 1 });
        assert.equal(denied.ok, false, JSON.stringify(denied));
        assert.equal(denied.code, "authorization_denied", JSON.stringify(denied));
        assert.equal(Object.hasOwn(denied, "events"), false);
      } finally {
        rpc?.close();
        await host?.close();
        removeTempRepository(parent);
      }
    },
  );

  async function connect(host: Awaited<ReturnType<typeof openDaemonHost>>, repoId: string) {
    const server = createJsonRpcProtocolServer({
      host,
      build: { commit: null },
      authContext: auth,
      emit: async () => undefined,
    });
    let id = 0;
    await server.handle({
      jsonrpc: "2.0",
      id: ++id,
      method: "protocol.hello",
      params: { protocolVersion: currentDaemonProtocolVersion },
    });
    const request = async (payload: Record<string, number>) => {
      const response = await server.handle({
        jsonrpc: "2.0",
        id: ++id,
        method: "repo.events.read",
        params: { repo: { repoId }, payload },
      });
      assert.ok(response && !Array.isArray(response) && "result" in response, JSON.stringify(response));
      return response.result as Record<string, unknown>;
    };
    return {
      close: server.close,
      request,
      page: async (payload: Record<string, number>) => {
        const result = await request(payload);
        assert.equal(result.schema, "canonical-event-page/v1", JSON.stringify(result));
        return result as unknown as Page;
      },
    };
  }

  async function openUnauthenticatedLocalTestClient(endpoint: string, extensions: readonly string[]) {
    const executionCredential = process.env.HARNESS_EXECUTION_CREDENTIAL;
    delete process.env.HARNESS_EXECUTION_CREDENTIAL;
    try {
      return await openDaemonJsonRpcClientAt(endpoint, 5000, 10000, undefined, undefined, extensions);
    } finally {
      if (executionCredential !== undefined) process.env.HARNESS_EXECUTION_CREDENTIAL = executionCredential;
    }
  }
});
