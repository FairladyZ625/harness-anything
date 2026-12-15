// Consolidated test case bodies from packages/storage/test/store/git-outbox-index.integration.test.ts (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import type { TestContext, TestOptions } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { compileEntityDocumentRematerialization, taskLifecycleWritePlan } from "@harness-anything/kernel";
import { docSyncWritePlan } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { makeTaskEventStore, makeTaskProjection } from "../../src/index.ts";
import { readNodeMaterializationDocuments } from "../../src/storage-backend.ts";
import {
  alignFollowerIndex,
  localGitProcessCount,
  localGitWorktreeSettlement,
} from "../../src/store/local-version-control-system.ts";
import { withTempStore, withTempStoreAsync } from "./helpers.ts";
import { taskCreated } from "./relation-graph-projection.fixtures.ts";
import { docBundle, eventAt, git, initRepo, repoLinkBundle } from "./task-event-store.fixtures.ts";
import { fileURLToPath } from "node:url";
import {
  activateEmptyCanonicalGeneration,
  makeSqliteTaskEventStore,
  openSqliteEventStore,
} from "../../src/sqlite/index.ts";
import { publishPendingSqliteGitOutbox } from "../../src/store/sqlite-git-outbox-publisher.ts";
import { openPersistentWriterEpoch } from "../../src/writer-epoch.ts";
import { gitPathRejectionReason } from "@harness-anything/kernel/internal/domain/git-path.ts";
import { validateCanonicalWriteBundle } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import { DatabaseSync } from "node:sqlite";
import { assertEntityFactory } from "../entity-factory.assertions.ts";
import { openEntityStore } from "../../src/store/entity-store.ts";
import { sqliteLedgerPath } from "../../src/store/sqlite-event-store.ts";
import { SQLITE_OCCURRED_AT_MS_SQL } from "../../src/store/sqlite-event-window.ts";
import { makeTaskProjectionReader } from "../../src/projection/rebuildable-task-projection.ts";
import {
  assertCanonicalFactoryLifecycle,
  assertHistoricalDateWindowAndImportParity,
  buildHistoricalTimestampFixtures,
  HISTORICAL_TIMESTAMP_CASES,
} from "../canonical-factory.assertions.ts";
import { assertWriterEpochFactory } from "../writer-epoch-factory.assertions.ts";

type Wave15CaseFn = (t: TestContext) => void | Promise<void>;

export function createGitOutboxIndexCases() {
  let case0!: Wave15CaseFn;
  let case1!: Wave15CaseFn;
  let case2!: Wave15CaseFn;
  let case3!: Wave15CaseFn;
  let case4!: Wave15CaseFn;
  let case5!: Wave15CaseFn;
  let case6!: Wave15CaseFn;
  let case7!: Wave15CaseFn;
  let case8!: Wave15CaseFn;
  let case9!: Wave15CaseFn;
  let case10!: Wave15CaseFn;
  let case11!: Wave15CaseFn;
  let case12!: Wave15CaseFn;
  let case13!: Wave15CaseFn;
  let case14!: Wave15CaseFn;
  let case15!: Wave15CaseFn;
  let case16!: Wave15CaseFn;
  let case17!: Wave15CaseFn;
  let case18!: Wave15CaseFn;
  let case19!: Wave15CaseFn;
  let case20!: Wave15CaseFn;
  let case21!: Wave15CaseFn;
  let meta0!: TestOptions;
  let meta1!: TestOptions;

  case0 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const inRepo = (target: string) => path.join(rootDir, target),
        draft = "harness/agents/local.json",
        staged = "harness/context/staged.md",
        options = { repoId: "outbox-index", rootDir };
      mkdirSync(inRepo("harness/agents"));
      mkdirSync(inRepo("harness/context"));
      writeFileSync(inRepo(draft), "{}\n");
      writeFileSync(inRepo(staged), "committed\n");
      git(rootDir, "add", draft, staged);
      git(rootDir, "commit", "-qm", "operator baseline");

      let store = makeTaskEventStore(options),
        projection = makeTaskProjection({ rootDir, eventStore: store });
      try {
        const taskId = "task_archive_index",
          created = taskCreated(1, taskId),
          event = {
            ...created,
            payload: { ...created.payload, task: { ...created.payload.task, status: "done" as const } },
          },
          plan = taskLifecycleWritePlan(event);
        store.append({ event, plan, blobs: [] });
        projection.apply(event, plan);
        const logical = `${projection.read(taskId).packagePath!}/task_plan.md`,
          archived = `harness/${logical}`,
          archivedBody = "# Completed package\n",
          docs = compileEntityDocumentRematerialization({
            opId: "archive-document",
            workspaceRevision: 2,
            actor: event.actor,
            source: "local",
            occurredAt: event.occurredAt,
            entityRefs: [`task/${taskId}`],
            rationale: "fixture",
            updates: [
              {
                path: logical,
                body: archivedBody,
                mediaType: "text/markdown",
                policyId: "markdown-body-replaceable/v1",
              },
            ],
          });
        store.append(docs);
        projection.apply(docs.event, docs.plan);
        await store.settlePendingMaterialization!("seed the include-done cut");
        assert.equal(git(rootDir, "status", "--porcelain", "--", "harness"), "");
        const head = git(rootDir, "rev-parse", "HEAD");
        projection.close();
        await store.drain();

        // Reproduce the index and disk left by a same-cut policy change on an earlier build.
        git(rootDir, "update-index", "--force-remove", "--", archived);
        unlinkSync(inRepo(archived));
        assert.equal(git(rootDir, "diff", "--cached", "--name-status"), `D\t${archived}`);
        writeFileSync(inRepo(draft), '{"dirty":true}\n');
        writeFileSync(inRepo(staged), "staged edit\n");
        git(rootDir, "add", staged);
        writeFileSync(inRepo(staged), "unstaged edit\n");

        let coldReads = 0;
        store = makeTaskEventStore({
          ...options,
          storage: { nodeTaskMaterializationPolicy: "in_flight" },
          readMaterializationDocuments: (forced, after, expected, previous) => {
            if (projection.readCut().watermark !== expected) return null;
            if (after === undefined) coldReads++;
            return readNodeMaterializationDocuments(projection, "in_flight", forced, after, previous);
          },
        });
        projection = makeTaskProjection({ rootDir, eventStore: store });
        await store.settlePendingMaterialization!("repair a previously divergent checkout");
        assert.equal(store.materializationHealth().state, "ok", JSON.stringify(store.materializationHealth()));
        assert.equal(git(rootDir, "rev-parse", "HEAD"), head, "repair keeps the existing Git cut");
        assert.equal(git(rootDir, "ls-files", "-v", "--", archived), `S ${archived}`);
        assert.equal(existsSync(inRepo(archived)), false);
        assert.equal(git(rootDir, "show", `HEAD:${archived}`), archivedBody.trim());
        assert.equal(git(rootDir, "diff", "--cached", "--name-status"), `M\t${staged}`);

        let operatorHead: string | null = null;
        for (const revision of [3, 4]) {
          const logicalPath = `context/published-${revision}.md`,
            document = docBundle(store, `# Publication ${revision}\n`, revision, `publish-${revision}`, logicalPath);
          store.append(document);
          projection.apply(document.event, document.plan);
          await store.settlePendingMaterialization!("publish an incremental cut");
          assert.equal(store.followerStatus().worktree.cut?.revision, revision);
          assert.equal(git(rootDir, "status", "--porcelain", "--", `harness/${logicalPath}`, archived), "");
          assert.equal(git(rootDir, "diff", "--cached", "--name-status"), `M\t${staged}`);
          if (operatorHead !== null) assert.equal(git(rootDir, "rev-parse", "HEAD^"), operatorHead);
          else {
            writeFileSync(inRepo("README.md"), "# Operator delivery\n");
            git(rootDir, "add", "README.md");
            git(rootDir, "commit", "-qm", "operator delivery", "--", "README.md");
            operatorHead = git(rootDir, "rev-parse", "HEAD");
          }
        }
        assert.equal(coldReads, 1, "ordinary writes use projection deltas after attach");
        assert.equal(readFileSync(inRepo(draft), "utf8"), '{"dirty":true}\n');
        assert.equal(readFileSync(inRepo(staged), "utf8"), "unstaged edit\n");
        assert.equal(git(rootDir, "show", `:${staged}`), "staged edit");
      } finally {
        await store.drain();
        projection.close();
      }
    });
  };

  case1 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const options = { repoId: "outbox-index-interrupted", rootDir },
        logical = "context/interrupted.md",
        target = `harness/${logical}`;
      const interrupted = makeTaskEventStore({
        ...options,
        killpoint: (point) => {
          if (point === "after_git_ref_update") throw new Error("after ref before index");
        },
      });
      try {
        interrupted.append(docBundle(interrupted, "# Interrupted\n", 1, "interrupted", logical));
        await interrupted.settlePendingMaterialization!("interrupt after updating the branch");
        assert.equal(interrupted.materializationHealth().lastError, "after ref before index");
        assert.equal(git(rootDir, "diff", "--cached", "--name-status", "--", target), `D\t${target}`);
      } finally {
        await interrupted.drain();
      }
      const head = git(rootDir, "rev-parse", "HEAD"),
        recovered = makeTaskEventStore(options);
      try {
        await recovered.settlePendingMaterialization!("recover the certified cut");
        assert.equal(recovered.followerStatus().worktree.cut?.revision, 1);
        assert.equal(git(rootDir, "rev-parse", "HEAD"), head);
        assert.equal(git(rootDir, "status", "--porcelain", "--", "harness"), "");
        assert.equal(readFileSync(path.join(rootDir, target), "utf8"), "# Interrupted\n");
      } finally {
        await recovered.drain();
      }
    });
  };

  case2 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const options = { repoId: "outbox-retirement-interrupted", rootDir },
        logical = "context/retired.md",
        target = `harness/${logical}`,
        authored = path.join(rootDir, target);
      let interrupt = false,
        store = makeTaskEventStore({
          ...options,
          killpoint: (point) => {
            if (interrupt && point === "after_git_ref_update") throw new Error("retirement before indexing");
          },
        }),
        projection = makeTaskProjection({ rootDir, eventStore: store });
      try {
        const created = docBundle(store, "# To retire\n", 1, "create", logical);
        assert.equal(created.event.schema, "doc-event/v1");
        store.append(created);
        projection.apply(created.event, created.plan);
        await store.settlePendingMaterialization!("seed retired preimage");
        const original = created.event.payload.changes[0]!,
          retirement = {
            ...created.event,
            eventId: "event-retire",
            opId: "retire",
            workspaceRevision: 2,
            payload: {
              executionId: null,
              baseLedgerSha: store.currentCut(),
              retirementReason: "superseded",
              changes: [
                {
                  path: original.path,
                  baseBlobSha256: original.candidate!.sha256,
                  candidate: null,
                  policyId: original.policyId,
                  regionProofs: [],
                },
              ],
            },
          },
          plan = docSyncWritePlan(retirement);
        interrupt = true;
        store.append({ event: retirement, plan, blobs: [] });
        projection.apply(retirement, plan);
        await store.settlePendingMaterialization!("leave the worktree at the previous revision");
        assert.equal(store.materializationHealth().lastError, "retirement before indexing");
        assert.equal(git(rootDir, "ls-tree", "--name-only", "HEAD", "--", target), "");
        assert.equal(readFileSync(authored, "utf8"), "# To retire\n");
        await store.drain();
        projection.close();

        store = makeTaskEventStore({
          ...options,
          readMaterializationDocuments: (forced, after, expected, previous) =>
            projection.readCut().watermark === expected
              ? readNodeMaterializationDocuments(projection, "include_done", forced, after, previous)
              : null,
        });
        projection = makeTaskProjection({ rootDir, eventStore: store });
        await store.settlePendingMaterialization!("recover retirement from the previous cut");
        assert.equal(store.followerStatus().worktree.cut?.revision, 2);
        assert.equal(existsSync(authored), false);
        assert.equal(git(rootDir, "status", "--porcelain", "--", "harness"), "");
      } finally {
        await store.drain();
        projection.close();
      }
    });
  };

  case3 = async (t) => {
    const runs: { entries: number; processes: number[]; milliseconds: number[] }[] = [];
    for (const entries of [20, 20_000]) {
      await withTempStoreAsync(async (rootDir) => {
        initRepo(rootDir);
        const oid = git(rootDir, "rev-parse", "HEAD:harness/.gitattributes"),
          index = Array.from(
            { length: entries },
            (_, i) => `100644 ${oid}\tharness/tasks/task_history_${i}/task_plan.md\0`,
          ).join("");
        execFileSync("git", ["-C", rootDir, "update-index", "-z", "--index-info"], { input: index });
        git(rootDir, "commit", "-qm", "unrelated task history");
        const store = makeTaskEventStore({ repoId: `outbox-sized-${entries}`, rootDir }),
          run = { entries, processes: [] as number[], milliseconds: [] as number[] };
        try {
          for (const revision of [1, 2, 3, 4]) {
            const before = localGitProcessCount(),
              started = performance.now();
            store.append(
              docBundle(store, "# One changed document\n", revision, `op-${revision}`, `context/only-${revision}.md`),
            );
            assert.equal(localGitProcessCount(), before, "SQLite acceptance does not start Git");
            await store.settlePendingMaterialization!("measure a fixed-size cut");
            assert.equal(store.followerStatus().worktree.cut?.revision, revision);
            if (revision === 1) continue;
            run.processes.push(localGitProcessCount() - before);
            run.milliseconds.push(Math.round(performance.now() - started));
          }
          assert.equal(git(rootDir, "diff", "--cached", "--name-only"), "");
          runs.push(run);
        } finally {
          await store.drain();
        }
      });
    }
    t.diagnostic(JSON.stringify(runs));
    assert.deepEqual(runs[0]?.processes, runs[1]?.processes);
  };

  meta0 = { skip: process.platform === "win32" ? "requires POSIX symlink semantics" : false };
  case4 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const externalParent = mkdtempSync(path.join(tmpdir(), "ha-relocated-ledger-")),
        externalHarness = path.join(externalParent, "private-harness"),
        options = { repoId: "outbox-relocated-ledger", rootDir },
        logical = "context/relocated.md";
      try {
        let store = makeTaskEventStore(options);
        try {
          store.append(docBundle(store, "# Relocated cut\n", 1, "relocated-1", logical));
          await store.settlePendingMaterialization!("publish rev 1 in original repository");
          assert.equal(store.materializationHealth().state, "ok", JSON.stringify(store.materializationHealth()));
        } finally {
          await store.drain();
        }

        // Relocate harness/ into an independent root-commit Git repository mounted via symlink.
        renameSync(path.join(rootDir, "harness"), externalHarness);
        git(externalHarness, "init", "-q", "-b", "main");
        git(externalHarness, "config", "user.name", "Test");
        git(externalHarness, "config", "user.email", "test@example.com");
        git(externalHarness, "add", ".");
        git(externalHarness, "commit", "--allow-empty", "-qm", "init relocated private ledger");
        const relocatedHead = git(externalHarness, "rev-parse", "HEAD");
        symlinkSync(externalHarness, path.join(rootDir, "harness"), "dir");

        // Reopen and settle WITHOUT appending a new event: commit === parent while SQLite still holds
        // the old repository's published_commit_sha, which does not exist in externalHarness.
        store = makeTaskEventStore(options);
        try {
          await store.settlePendingMaterialization!("settle relocated ledger at existing revision");
          assert.equal(store.materializationHealth().state, "ok", JSON.stringify(store.materializationHealth()));
          assert.equal(store.followerStatus().worktree.cut?.revision, 1);
          assert.equal(git(externalHarness, "rev-parse", "HEAD"), relocatedHead);
          assert.equal(git(externalHarness, "status", "--porcelain"), "");

          // Sync materialize and subsequent incremental publication both work cleanly.
          const synced = store.materialize({});
          assert.equal(synced.status, "visible");
          store.append(docBundle(store, "# Relocated cut 2\n", 2, "relocated-2", "context/relocated-2.md"));
          await store.settlePendingMaterialization!("publish rev 2 in relocated repository");
          assert.equal(store.materializationHealth().state, "ok", JSON.stringify(store.materializationHealth()));
          assert.equal(store.followerStatus().worktree.cut?.revision, 2);
          assert.equal(git(externalHarness, "status", "--porcelain"), "");
        } finally {
          await store.drain();
        }
      } finally {
        removeTempRepository(externalParent);
      }
    });
  };

  meta1 = { skip: process.platform === "win32" ? "requires POSIX symlink semantics" : false };
  case5 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const externalParent = mkdtempSync(path.join(tmpdir(), "ha-relocated-root-lag-")),
        externalHarness = path.join(externalParent, "private-harness"),
        options = { repoId: "outbox-relocated-root-lag", rootDir };
      try {
        let store = makeTaskEventStore(options),
          projection = makeTaskProjection({ rootDir, eventStore: store });
        try {
          const doc1 = docBundle(store, "# Cut 1\n", 1, "lag-1", "context/lag-1.md");
          store.append(doc1);
          projection.apply(doc1.event, doc1.plan);
          await store.settlePendingMaterialization!("publish rev 1 in original repository");
          const doc2 = docBundle(store, "# Cut 2\n", 2, "lag-2", "context/lag-2.md");
          store.append(doc2);
          projection.apply(doc2.event, doc2.plan);
          await store.settlePendingMaterialization!("publish rev 2 in original repository");
        } finally {
          projection.close();
          await store.drain();
        }

        // Relocate harness/ into a single root commit (no parent^) and remove the worktree manifest so
        // gitRevision (2) > diskRevision (0) while published_commit_sha points to the old repository.
        renameSync(path.join(rootDir, "harness"), externalHarness);
        git(externalHarness, "init", "-q", "-b", "main");
        git(externalHarness, "config", "user.name", "Test");
        git(externalHarness, "config", "user.email", "test@example.com");
        git(externalHarness, "add", ".");
        git(externalHarness, "commit", "--allow-empty", "-qm", "root commit at rev 2");
        unlinkSync(path.join(externalHarness, "events", "segments", "manifest.json"));
        symlinkSync(externalHarness, path.join(rootDir, "harness"), "dir");

        store = makeTaskEventStore({
          ...options,
          readMaterializationDocuments: (forced, after, expected, previous) =>
            projection.readCut().watermark === expected
              ? readNodeMaterializationDocuments(projection, "include_done", forced, after, previous)
              : null,
        });
        projection = makeTaskProjection({ rootDir, eventStore: store });
        try {
          await store.settlePendingMaterialization!("recover lagging disk on relocated root commit");
          assert.equal(store.materializationHealth().state, "ok", JSON.stringify(store.materializationHealth()));
          assert.equal(store.followerStatus().worktree.cut?.revision, 2);
          assert.equal(existsSync(path.join(externalHarness, "events", "segments", "manifest.json")), true);
          assert.equal(git(externalHarness, "status", "--porcelain"), "");
        } finally {
          projection.close();
          await store.drain();
        }
      } finally {
        removeTempRepository(externalParent);
      }
    });
  };

  {
    // Consolidated from packages/storage/test/store/host-git-outbox.integration.test.ts

    // dec_04A9211B073F29F0FC1E1CA573 CH2: authority, restart recovery, and stale-owner negative control.
    case6 = async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "host-git-outbox-")),
        repoId = "host-outbox-recovery";
      t.after(() => removeTempRepository(rootDir));
      initRepo(rootDir);
      activateEmptyCanonicalGeneration({ rootInput: rootDir, repoId });
      const options = { repoId, rootDir },
        before = git(rootDir, "rev-parse", "HEAD"),
        event = eventAt(1),
        store = makeSqliteTaskEventStore(options),
        processes = localGitProcessCount();
      const accepted = store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
      assert.equal(accepted.revision, 1);
      assert.equal(accepted.commitSha, null);
      assert.equal(localGitProcessCount(), processes, "canonical acceptance cannot spawn a Git subprocess");
      assert.equal(store.gitOutboxState!().pendingRevision, 1);
      assert.equal(store.gitOutboxState!().publishedRevision, 0);
      assert.equal(git(rootDir, "rev-parse", "HEAD"), before);
      await store.drain();

      // A fresh publisher has no in-memory append callback or remembered baseline.
      const published = await publishPendingSqliteGitOutbox(options),
        head = git(rootDir, "rev-parse", "HEAD");
      assert.equal(published.followerStatus.git.status, "verified");
      assert.notEqual(head, before);
      const repeated = await publishPendingSqliteGitOutbox(options);
      assert.equal(repeated.followerStatus.git.cut?.revision, 1);
      assert.equal(git(rootDir, "rev-parse", "HEAD"), head, "recovery replays no duplicate Git commit");
      const reopened = makeSqliteTaskEventStore(options);
      try {
        assert.equal(reopened.readHead()?.revision, 1, "publication does not append a second canonical event");
        assert.equal(reopened.gitOutboxState!().publishedRevision, 1);
      } finally {
        await reopened.drain();
      }
    };

    case7 = async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "host-git-outbox-fence-")),
        repoId = "host-outbox-fence";
      t.after(() => removeTempRepository(rootDir));
      initRepo(rootDir);
      activateEmptyCanonicalGeneration({ rootInput: rootDir, repoId });
      const epoch = openPersistentWriterEpoch({ stateRoot: path.join(rootDir, "epochs"), holderId: "first" }),
        first = epoch.acquire(repoId),
        event = eventAt(1),
        withAppendFence = <T>(work: () => T) => epoch.withAppendFence(repoId, first.epoch, first.holderId, work),
        store = makeSqliteTaskEventStore({ repoId, rootDir, writerFence: () => first, withAppendFence });
      t.after(() => epoch.close());
      store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
      await store.drain();
      const head = git(rootDir, "rev-parse", "HEAD");
      epoch.acquire(repoId);
      await assert.rejects(
        publishPendingSqliteGitOutbox({
          repoId,
          rootDir,
          withFollowerFence: (work) => epoch.withFollowerFence(repoId, first.epoch, first.holderId, work),
        }),
      );
      assert.equal(git(rootDir, "rev-parse", "HEAD"), head, "stale publisher cannot advance the Git ref");
      const reopened = makeSqliteTaskEventStore({ repoId, rootDir });
      try {
        assert.equal(reopened.gitOutboxState!().publishedRevision, 0);
      } finally {
        await reopened.drain();
      }
    };

    case8 = async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "host-outbox-process-restart-")),
        repoId = "host-outbox-process-restart";
      t.after(() => removeTempRepository(rootDir));
      initRepo(rootDir);
      activateEmptyCanonicalGeneration({ rootInput: rootDir, repoId });
      const before = git(rootDir, "rev-parse", "HEAD"),
        accepted = spawnSync(
          process.execPath,
          [
            "--experimental-strip-types",
            fileURLToPath(new URL("./host-outbox-accepted.fixture.mjs", import.meta.url)),
            rootDir,
            repoId,
          ],
          { encoding: "utf8" },
        );
      assert.equal(accepted.status, 0, accepted.stderr);
      assert.equal(git(rootDir, "rev-parse", "HEAD"), before);
      const published = await publishPendingSqliteGitOutbox({ rootDir, repoId }),
        commit = git(rootDir, "rev-parse", "HEAD");
      assert.equal(published.followerStatus.git.cut?.revision, 1);
      assert.notEqual(commit, before);
      await publishPendingSqliteGitOutbox({ rootDir, repoId });
      assert.equal(git(rootDir, "rev-parse", "HEAD"), commit);
    };

    case9 = async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "host-commit-declaration-")),
        repoId = "host-commit-declaration";
      t.after(() => removeTempRepository(rootDir));
      activateEmptyCanonicalGeneration({ rootInput: rootDir, repoId });
      const event = eventAt(1),
        store = makeSqliteTaskEventStore({
          repoId,
          rootDir,
          canonicalWriter: {
            append: () => assert.fail("invalid declarations cannot cross the commit port"),
            appendRejection: () => assert.fail("invalid declarations cannot mutate command outcomes"),
            pruneReplicationLog: () => assert.fail("invalid declarations cannot prune the ledger"),
          },
        });
      try {
        assert.throws(() => store.append({ event, plan: structuredClone(taskLifecycleWritePlan(event)), blobs: [] }), {
          code: "invalid_write_plan",
        });
        assert.equal(store.readHead(), null);
      } finally {
        await store.drain();
      }
    };

    case10 = async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "host-commit-content-")),
        repoId = "host-commit-content";
      t.after(() => removeTempRepository(rootDir));
      activateEmptyCanonicalGeneration({ rootInput: rootDir, repoId });
      const writer = makeSqliteTaskEventStore({ repoId, rootDir });
      let transported = 0;
      const host = makeSqliteTaskEventStore({
        repoId,
        rootDir,
        canonicalWriter: {
          ...writer,
          append: (bundle, preparation) => {
            transported++;
            assert.equal(preparation?.authoredRoot, path.join(rootDir, "harness"));
            return writer.append(bundle, preparation);
          },
        },
      });
      try {
        const valid = docBundle(writer, "# Shared\nbody\n", 1, "content-admission", "notes/shared.md");
        assert.throws(
          () => host.append({ ...valid, blobs: valid.blobs.map((blob) => ({ ...blob, body: "# Shared\nevil\n" })) }),
          { code: "invalid_write_plan" },
        );
        assert.equal(transported, 1, "content validation must be proven at the real storage boundary");
        assert.equal(writer.readHead(), null, "rejected bytes cannot produce a canonical event");
        assert.equal(host.append(valid).revision, 1, "the same declaration with correct bytes remains admissible");
      } finally {
        await host.drain();
        await writer.drain();
      }
    };

    // F2: accepting a newer cut while the host publishes must not erase its recovery baseline.
    case11 = async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "outbox-baseline-race-")),
        repoId = "outbox-baseline-race";
      t.after(() => removeTempRepository(rootDir));
      activateEmptyCanonicalGeneration({ rootInput: rootDir, repoId });
      mkdirSync(path.join(rootDir, "harness/context"), { recursive: true });
      writeFileSync(path.join(rootDir, "harness/context/second.md"), "second");
      const store = makeSqliteTaskEventStore({ repoId, rootDir }),
        sqlite = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 });
      try {
        store.append(docBundle(store, "first", 1, "first", "context/first.md"));
        store.append(docBundle(store, "second", 2, "second", "context/second.md"));
        assert.equal(sqlite.gitOutboxState().baselines.has("context/second.md"), true);
        sqlite.markGitOutboxPublished({ revision: 1, commitSha: null, clearBaselines: true });
        assert.equal(
          sqlite.gitOutboxState().baselines.has("context/second.md"),
          true,
          "newer durable baseline survives earlier acknowledgement",
        );
        assert.equal(sqlite.gitOutboxState().pendingRevision, 2);
        sqlite.markGitOutboxPublished({ revision: 2, commitSha: null, clearBaselines: true });
        assert.equal(sqlite.gitOutboxState().baselines.size, 0);
      } finally {
        sqlite.close();
        await store.drain();
      }
    };
  }

  {
    // Consolidated from packages/storage/test/store/git-path-admission.test.ts

    // Use update-index --cacheinfo, the publication boundary, without requiring the host filesystem
    // to create NTFS streams or HFS-aliased filenames. Both protections are explicit, not host config.
    case12 = () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-git-path-oracle-"));
      try {
        initRepo(root);
        const oid = execFileSync("git", ["-C", root, "hash-object", "-w", "--stdin"], {
          input: "target",
          encoding: "utf8",
        }).trim();
        for (const mode of ["100644", "120000"]) {
          for (const name of [
            ".git",
            ".GIT",
            "git~1",
            ".git .",
            ".git:stream",
            "git~1::$INDEX_ALLOCATION",
            ".g\u200cit",
            "\ufeff.git",
            ".git\u206f",
            ".github",
            "foo.git",
            "git~2",
            "git~10",
            ".git.txt",
            ".git\u200b",
            ".gitmodules",
            ".gitmodules .",
            ".gitmodules:stream",
            ".git\u200cmodules",
            "gitmod~1",
            "gitmod~4",
            "gitmod~5",
            "gi7eba~1",
            "gi7eb~10",
            "gi~12345",
            "gi~01234",
            "gi7eba~10",
          ]) {
            for (const logical of [`artifacts/${name}/file`, `artifacts/${name}`]) {
              const result = spawnSync(
                  "git",
                  [
                    "-C",
                    root,
                    "-c",
                    "core.protectHFS=true",
                    "-c",
                    "core.protectNTFS=true",
                    "update-index",
                    "--replace",
                    "--add",
                    "--cacheinfo",
                    mode,
                    oid,
                    logical,
                  ],
                  { encoding: "utf8" },
                ),
                rejected = gitPathRejectionReason(logical, mode === "120000") !== null;
              assert.equal(result.error, undefined);
              const nativeSyntaxRejected =
                process.platform === "win32" && [".gitmodules .", ".gitmodules:stream"].includes(name);
              assert.equal(
                result.status === 0,
                !(rejected || nativeSyntaxRejected),
                `${mode} ${JSON.stringify(logical)}: ${result.stderr}`,
              );
              if (rejected) assert.match(result.stderr, /Invalid path|invalid path/u);
            }
          }
        }
        for (const name of ["CONIN$", "CONOUT$.log", "LPT0", "CON .txt", "COM1 .log", "log\t.txt"]) {
          const logical = `artifacts/${name}`,
            result = spawnSync(
              "git",
              [
                "-C",
                root,
                "-c",
                "core.protectNTFS=true",
                "update-index",
                "--add",
                "--cacheinfo",
                "100644",
                oid,
                logical,
              ],
              { encoding: "utf8" },
            );
          assert.equal(result.error, undefined);
          assert.equal(result.status === 0, process.platform !== "win32", `${name}: ${result.stderr}`);
          assert.notEqual(gitPathRejectionReason(logical), null, "portable admission also protects Windows peers");
        }
      } finally {
        removeTempRepository(root);
      }
    };

    case13 = async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-git-path-bundle-"));
      initRepo(rootDir);
      const store = makeTaskEventStore({ rootDir, repoId: "git-path-bundle" });
      try {
        const bad = docBundle(store, "# Bad\n", 1, "op-bad-path", "tasks/task/artifacts/.git/HEAD"),
          good = docBundle(store, "# Good\n", 2, "op-good-path", "tasks/task/artifacts/.github/foo.git"),
          before = store.readHead();
        assert.throws(() => store.append({ ...good, preceding: [bad] }), { code: "invalid_write_plan" });
        assert.deepEqual(store.readHead(), before);
        for (const bundle of [bad, good]) {
          assert.equal(store.readEvent(bundle.event.opId), null);
          assert.equal(store.readCommandOutcome(bundle.event.opId), null);
          assert.equal(store.readContentBlob(bundle.blobs[0]!.sha256), null);
        }
        assert.throws(() => validateCanonicalWriteBundle(repoLinkBundle("context/.gitmodules", "target")), {
          code: "invalid_write_plan",
        });
        // Portable syntax remains the existing write-plan contract: no normalization into another target.
        for (const target of [
          "tasks/./file",
          "tasks/../file",
          "tasks//file",
          "tasks/.git:stream/file",
          "tasks/.git./file",
        ])
          assert.throws(
            () => validateCanonicalWriteBundle(docBundle(store, "# Bad\n", 1, "op-syntax", target)),
            undefined,
            target,
          );
      } finally {
        await store.drain();
        removeTempRepository(rootDir);
      }
    };
  }

  {
    // Consolidated from packages/storage/test/store/local-version-control-settlement.test.ts

    function git(repoRoot: string, ...args: readonly string[]): string {
      return execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8" }).trim();
    }

    function ledger(rootDir: string): string {
      const repoRoot = path.join(rootDir, "ledger");
      mkdirSync(repoRoot, { recursive: true });
      git(repoRoot, "init", "--quiet");
      return repoRoot;
    }

    /** Plants a leftover settlement marker exactly where a killed writer would have left it. */
    function plant(directory: string, name: string): string {
      mkdirSync(directory, { recursive: true });
      const marker = path.join(directory, name);
      writeFileSync(marker, "leaked", "utf8");
      return marker;
    }

    /** A pid that belonged to a process which has provably exited. */
    function deadPid(): number {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const { pid } = spawnSync(process.execPath, ["-e", "0"], { stdio: "ignore" });
        try {
          process.kill(pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") return pid;
        }
      }
      throw new Error("could not obtain a pid whose process has exited");
    }

    case14 = () => {
      withTempStore((rootDir) => {
        const repoRoot = ledger(rootDir),
          directory = path.join(repoRoot, "tasks", "t1"),
          pid = deadPid(),
          settleMarker = plant(directory, `.ha-settle-${pid}-0`),
          visibleMarker = plant(directory, `.ha-visible-${pid}-3`);

        localGitWorktreeSettlement.visible(repoRoot, [{ target: "tasks/t1/INDEX.md", body: "# t1\n" }]);

        assert.equal(existsSync(settleMarker), false);
        assert.equal(existsSync(visibleMarker), false);
        assert.equal(readFileSync(path.join(directory, "INDEX.md"), "utf8"), "# t1\n");
      });
    };

    case15 = () => {
      withTempStore((rootDir) => {
        const repoRoot = ledger(rootDir),
          target = path.join(repoRoot, "state.md"),
          stale = new Error("stale owner");
        writeFileSync(target, "old");
        git(repoRoot, "add", "state.md");
        git(repoRoot, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--message=base");
        writeFileSync(target, "successor");
        git(repoRoot, "add", "state.md");
        git(
          repoRoot,
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.invalid",
          "commit",
          "--quiet",
          "--message=successor",
        );
        const before = readFileSync(path.join(repoRoot, ".git/index")),
          withFence = () => {
            throw stale;
          },
          operations = [
            () => localGitWorktreeSettlement.visible(repoRoot, [{ target: "state.md", body: "old" }], { withFence }),
            () => localGitWorktreeSettlement.deleteVisible(repoRoot, ["state.md"], { withFence }),
            () => localGitWorktreeSettlement.visible(repoRoot, [{ directory: "old-directory" }], { withFence }),
            () => localGitWorktreeSettlement.retireEmptyDirectories(repoRoot, ["empty"], withFence),
            () =>
              alignFollowerIndex(
                {
                  repoRoot,
                  authoredRef: git(repoRoot, "symbolic-ref", "HEAD"),
                  authoredPrefix: "",
                  previous: "HEAD",
                  head: "HEAD^",
                },
                withFence,
              ),
          ];
        mkdirSync(path.join(repoRoot, "empty"));
        for (const operation of operations) assert.throws(operation, (error) => error === stale);
        assert.equal(readFileSync(target, "utf8"), "successor");
        assert.deepEqual(readFileSync(path.join(repoRoot, ".git/index")), before);
        assert.equal(existsSync(path.join(repoRoot, "empty")), true);
        assert.equal(existsSync(path.join(repoRoot, "old-directory")), false);
        assert.deepEqual(
          readdirSync(repoRoot).filter((name) => name.startsWith(".ha-visible-")),
          [],
        );
      });
    };

    // A plain `git status` opportunistically writes the refreshed index, so this fingerprint read
    // overlapping the settlement worker's update-index could overwrite the freshly settled index with
    // the older snapshot it read (F-B9DAA193). The read must never rewrite the index.
    case16 = () => {
      withTempStore((rootDir) => {
        const repoRoot = ledger(rootDir);
        writeFileSync(path.join(repoRoot, "tracked.md"), "body\n");
        git(repoRoot, "add", "tracked.md");
        git(repoRoot, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--message=base");
        // Stat-stale the tracked file so an index-writing status has a refresh worth persisting.
        const stale = new Date(Date.now() - 60_000);
        utimesSync(path.join(repoRoot, "tracked.md"), stale, stale);
        const index = path.join(repoRoot, ".git", "index"),
          before = statSync(index),
          fingerprint = localGitWorktreeSettlement.changesFingerprint(repoRoot, "."),
          after = statSync(index);
        assert.equal(fingerprint, null);
        assert.equal(
          `${after.ino}:${after.mtimeMs}`,
          `${before.ino}:${before.mtimeMs}`,
          "the fingerprint read must leave the Git index file untouched",
        );
      });
    };
  }

  {
    // Consolidated from packages/storage/test/store/canonical-factory.integration.test.ts

    case17 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        const repoId = "sqlite-factory",
          store = makeTaskEventStore({ rootDir, repoId }),
          projection = makeTaskProjection({ rootDir, eventStore: store });
        try {
          assertCanonicalFactoryLifecycle({
            store,
            projection,
            taskId: "task-factory",
            executionId: "execution-factory",
            reader: () => makeTaskProjectionReader({ rootDir }),
          });
          assertEntityFactory({
            store,
            open: () => openEntityStore(rootDir),
            withReadSession: (read) => {
              const reader = makeTaskProjectionReader({ rootDir });
              try {
                reader.withSession(() => read());
              } finally {
                reader.close();
              }
            },
          });
        } finally {
          projection.close();
          await store.drain();
        }
      });
    };

    case18 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        await assertWriterEpochFactory({ rootDir, repoId: "sqlite-epoch" });
      });
    };

    case19 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        const repoId = "sqlite-dm01-dm04";
        const baseEvents = Array.from({ length: HISTORICAL_TIMESTAMP_CASES.length }, (_, idx) => {
          const ev = eventAt(idx + 1);
          return { ...ev, eventId: `hist-ts-event-${idx + 1}`, opId: `hist-ts-op-${idx + 1}` };
        });
        let store = makeTaskEventStore({ rootDir, repoId });
        for (const ev of baseEvents) {
          store.append({ event: ev, plan: taskLifecycleWritePlan(ev), blobs: [] });
        }
        await store.drain();
        // Simulate historical persisted rows with sub-ms fractions, ±23:59 offsets, and non-ms UTC timestamps
        const db = new DatabaseSync(sqliteLedgerPath(rootDir));
        try {
          const stmt = db.prepare("UPDATE event SET occurred_at=?, event_json=?, digest=? WHERE revision=?");
          for (const row of buildHistoricalTimestampFixtures(baseEvents)) {
            stmt.run(row.occurredAt, row.eventJson, row.digest, row.revision);
          }
          // Verify the SQLite planner uses the expression index event_occurred_at_ms_revision (no table scan).
          const plan = db
            .prepare(
              `EXPLAIN QUERY PLAN SELECT (${SQLITE_OCCURRED_AT_MS_SQL}) AS ms, revision FROM event ` +
                `WHERE (${SQLITE_OCCURRED_AT_MS_SQL})>=? AND (${SQLITE_OCCURRED_AT_MS_SQL})<=? ` +
                "AND revision>? AND revision<=? " +
                `ORDER BY (${SQLITE_OCCURRED_AT_MS_SQL}) ASC, revision ASC LIMIT ?`,
            )
            .all(Date.parse("2026-11-05T00:00:00.000Z"), Date.parse("2026-11-05T23:59:59.999Z"), 0, 100, 10);
          assert.match(
            plan.map((row) => String(row.detail)).join("\n"),
            /USING COVERING INDEX event_occurred_at_ms_revision/u,
          );
        } finally {
          db.close();
        }
        store = makeTaskEventStore({ rootDir, repoId });
        const projection = makeTaskProjection({ rootDir, eventStore: store });
        try {
          projection.rebuild();
          assertHistoricalDateWindowAndImportParity({
            store,
            projection,
            importedTaskId: "task_sqlite_imported_done",
          });
        } finally {
          projection.close();
          await store.drain();
        }
      });
    };

    case20 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        const repoId = "sqlite-dm03-sparse";
        const store = makeTaskEventStore({ rootDir, repoId });
        const matchingBefore = 30;
        const gapSize = 1_500;
        const matchingAfter = 30;
        const batch: ReturnType<typeof eventAt>[] = [];
        for (let rev = 1; rev <= matchingBefore + gapSize + matchingAfter; rev += 1) {
          const inWindow = rev <= matchingBefore || rev > matchingBefore + gapSize;
          const ev = eventAt(rev);
          batch.push({
            ...ev,
            occurredAt: inWindow ? "2026-11-05T12:00:00.000Z" : "2026-11-06T12:00:00.000Z",
          });
        }
        for (let offset = 0; offset < batch.length; offset += 100) {
          const slice = batch.slice(offset, offset + 100).map((event) => ({
            event,
            plan: taskLifecycleWritePlan(event),
            blobs: [] as const,
          }));
          const terminal = slice.pop()!;
          store.append({ ...terminal, preceding: slice });
        }
        try {
          const collected: number[] = [];
          let afterRevision = 0;
          let maxRevision: number | undefined;
          let continuation: string | undefined;
          let pages = 0;
          for (;;) {
            const page = store.readEventWindow!({
              afterRevision,
              ...(maxRevision === undefined ? {} : { maxRevision }),
              ...(continuation === undefined ? {} : { continuation }),
              after: "2026-11-05T00:00:00.000Z",
              before: "2026-11-05T23:59:59.999Z",
              limit: 20,
            });
            pages += 1;
            for (const ev of page.events) collected.push(ev.workspaceRevision);
            maxRevision = page.windowMaxRevision;
            continuation = page.continuation;
            if (page.done) break;
            afterRevision = page.lastScannedRevision;
          }
          assert.equal(pages, 3);
          assert.equal(collected.length, matchingBefore + matchingAfter);
          assert.equal(collected[0], 1);
          assert.equal(collected[matchingBefore - 1], matchingBefore);
          assert.equal(collected[matchingBefore], matchingBefore + gapSize + 1);
          assert.equal(collected.at(-1), matchingBefore + gapSize + matchingAfter);
        } finally {
          await store.drain();
        }
      });
    };

    case21 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        const repoId = "sqlite-dm03-narrow-wide";
        const store = makeTaskEventStore({ rootDir, repoId });
        const baseMs = Date.parse("2026-09-01T10:00:00.000Z");
        const dayMs = 86_400_000;
        const allEvents: ReturnType<typeof eventAt>[] = [];
        let rev = 1;
        // 40 active UTC days (> 32 days) with interleaved non-matching out-of-window events and non-monotonic timestamps.
        for (let day = 0; day < 40; day += 1) {
          // Non-monotonic pair inside each day (rev+1 has earlier timestamp than rev)
          const dayStart = baseMs + day * dayMs;
          allEvents.push({
            ...eventAt(rev),
            occurredAt: new Date(dayStart + 30_000).toISOString(),
          });
          rev += 1;
          allEvents.push({
            ...eventAt(rev),
            occurredAt: new Date(dayStart + 10_000).toISOString(),
          });
          rev += 1;
          // Same-day non-matching events outside the 10:00..10:05 narrow window (at 18:00) + out-of-range events in Nov
          for (let g = 0; g < 10; g += 1) {
            allEvents.push({
              ...eventAt(rev),
              occurredAt: day === 0 ? "2026-09-01T18:00:00.000Z" : "2026-11-20T12:00:00.000Z",
            });
            rev += 1;
          }
        }
        for (let offset = 0; offset < allEvents.length; offset += 100) {
          const slice = allEvents.slice(offset, offset + 100).map((event) => ({
            event,
            plan: taskLifecycleWritePlan(event),
            blobs: [] as const,
          }));
          const terminal = slice.pop()!;
          store.append({ ...terminal, preceding: slice });
        }
        try {
          // 1) Wide >32-day window across all 40 active days: must return strictly revision ASC order!
          const wideRevs: number[] = [];
          let afterRevision = 0;
          let maxRevision: number | undefined;
          let continuation: string | undefined;
          for (;;) {
            const page = store.readEventWindow!({
              afterRevision,
              ...(maxRevision === undefined ? {} : { maxRevision }),
              ...(continuation === undefined ? {} : { continuation }),
              after: "2026-09-01T00:00:00.000Z",
              before: "2026-10-10T23:59:59.999Z",
              limit: 17,
            });
            for (const ev of page.events) wideRevs.push(ev.workspaceRevision);
            maxRevision = page.windowMaxRevision;
            continuation = page.continuation;
            if (page.done) break;
            afterRevision = page.lastScannedRevision;
          }
          // 40 days * 2 matching + 10 same-day 18:00 events on day 0 = 90 events, strictly ascending revision
          assert.equal(wideRevs.length, 90);
          for (let i = 1; i < wideRevs.length; i += 1) {
            assert.ok(wideRevs[i]! > wideRevs[i - 1]!, `expected strictly ascending revisions: ${wideRevs.join(",")}`);
          }

          // 2) Narrow intra-day window on 2026-09-01 [10:00:00, 10:05:00]: excludes the 10 same-day 18:00 events!
          const narrow = store.readEventWindow!({
            afterRevision: 0,
            after: "2026-09-01T10:00:00.000Z",
            before: "2026-09-01T10:05:00.000Z",
            limit: 10,
          });
          assert.equal(narrow.done, true);
          assert.deepEqual(
            narrow.events.map((e) => e.workspaceRevision),
            [1, 2],
          );
        } finally {
          await store.drain();
        }
      });
    };
  }

  return {
    case0,
    case1,
    case2,
    case3,
    case4,
    case5,
    case6,
    case7,
    case8,
    case9,
    case10,
    case11,
    case12,
    case13,
    case14,
    case15,
    case16,
    case17,
    case18,
    case19,
    case20,
    case21,
    meta0,
    meta1,
  };
}
