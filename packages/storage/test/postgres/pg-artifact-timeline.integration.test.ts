// harness-test-tier: integration
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { ARTIFACT_TIMELINE_COUNT_CAP } from "@harness-anything/kernel";
import {
  artifactRetirementEntry,
  backfillPgArtifactDocuments,
  flushPgArtifactDocuments,
  projectPgArtifactDocument,
  readPgArtifactTimeline,
} from "../../src/pg/pg-artifact-timeline.ts";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { docBundle } from "../store/task-event-store.fixtures.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";

const base = { tenantId: "t", projectId: "p", policyEpoch: 1 },
  html = { mediaType: "text/html", policyId: "opaque-textual-whole-file/v1", size: 7 },
  markdown = { mediaType: "text/markdown", policyId: "markdown-body-replaceable/v1", size: 9 };

const byCodePoint = (left: string, right: string): number => {
  const leftPoints = [...left],
    rightPoints = [...right];
  for (let index = 0; index < Math.min(leftPoints.length, rightPoints.length); index += 1) {
    const leftPoint = leftPoints[index]!.codePointAt(0)!,
      rightPoint = rightPoints[index]!.codePointAt(0)!;
    if (leftPoint !== rightPoint) return leftPoint - rightPoint;
  }
  return leftPoints.length - rightPoints.length;
};

test("PostgreSQL artifact timeline index invariants", async (t) => {
  const fixture = await pgRuntimeFixture();
  const clearTables = async () => {
    await fixture.adminPool.query(
      "TRUNCATE ha_artifact_documents, ha_artifact_counts, ha_projection_values, ha_task_snapshots, ha_projection_meta, ha_events, ha_repo_heads, ha_content_blobs, ha_command_outcomes CASCADE",
    );
  };
  try {
    const client = fixture.adminPool;

    await t.test(
      "readers isolate rows and totals, the relative path is package-relative, and readiness gates a partial index",
      async () => {
        await clearTables();
        const scopeA = { ...base, readers: ["a"] },
          scopeB = { ...base, readers: ["b"] },
          scopeAll = { ...base, readers: [] as string[] };
        await projectPgArtifactDocument(
          client,
          scopeA,
          "tasks/pkg-a/artifacts/a.html",
          html,
          "2026-08-01T00:00:00.000Z",
        );
        await projectPgArtifactDocument(
          client,
          scopeB,
          "tasks/pkg-a/artifacts/b.html",
          html,
          "2026-08-02T00:00:00.000Z",
        );
        const pageA = await readPgArtifactTimeline(client, scopeA, { kind: "html", limit: 10 });
        assert.deepEqual(
          pageA.rows.map(({ relative }) => relative),
          ["artifacts/a.html"],
        );
        assert.deepEqual(pageA.counts, { html: 1, md: 0, raw: 0 });
        const pageB = await readPgArtifactTimeline(client, scopeB, { kind: "html", limit: 10 });
        assert.deepEqual(
          pageB.rows.map(({ relative }) => relative),
          ["artifacts/b.html"],
        );
        assert.deepEqual(pageB.counts, { html: 1, md: 0, raw: 0 });
        const pageAll = await readPgArtifactTimeline(client, scopeAll, { kind: "html", limit: 10 });
        assert.equal(pageAll.rows.length, 2);
        assert.deepEqual(pageAll.counts, { html: 2, md: 0, raw: 0 });

        await client.query(
          `INSERT INTO ha_projection_meta(tenant_id,project_id,policy_epoch,readers,projection_name,schema_version,watermark,source_revision,artifact_index_version)
           VALUES ('t','p',1,'{}','task/v1',5,1,1,0)`,
        );
        await assert.rejects(() => readPgArtifactTimeline(client, scopeA, { kind: "html", limit: 1 }), {
          code: "projection_pending",
        });

        await clearTables();
        await client.query(
          `INSERT INTO ha_repo_heads(tenant_id,project_id,repo_id,revision,head_op_id,head_event_digest,head_digest,policy_epoch,readers) VALUES ('t','p','repo',1,'op-1','sha256:x','sha256:x',1,'{}')`,
        );
        await client.query(
          `INSERT INTO ha_events(tenant_id,project_id,repo_id,revision,op_id,event_id,event_type,event_json,event_digest,occurred_at,policy_epoch,readers)
           VALUES ('t','p','repo',1,'op-1','ev-1','doc_submitted','{}','sha256:x','2026-08-03T00:00:00.000Z',1,'{}')`,
        );
        await client.query(
          `INSERT INTO ha_projection_values(tenant_id,project_id,policy_epoch,model,entity_id,owner_id,workspace_revision,value,document_metadata,readers)
           VALUES ('t','p',1,'document','tasks/pkg-a/artifacts/old.html','',1,$1,$2,$3)`,
          [
            "x",
            JSON.stringify({
              path: "tasks/pkg-a/artifacts/old.html",
              size: 9,
              mediaType: "text/html",
              policyId: "opaque-textual-whole-file/v1",
            }),
            ["a"],
          ],
        );
        await client.query(
          `INSERT INTO ha_projection_meta(tenant_id,project_id,policy_epoch,readers,projection_name,schema_version,watermark,source_revision,artifact_index_version)
           VALUES ('t','p',1,'{}','task/v1',5,1,1,0)`,
        );
        assert.equal(await backfillPgArtifactDocuments(client, base, "repo"), 1);
        const backfilled = await readPgArtifactTimeline(client, scopeA, { kind: "html", limit: 10 });
        assert.deepEqual(
          backfilled.rows.map(({ relative }) => relative),
          ["artifacts/old.html"],
        );
        assert.deepEqual(backfilled.counts, { html: 1, md: 0, raw: 0 });
        assert.equal((await readPgArtifactTimeline(client, scopeB, { kind: "html", limit: 10 })).rows.length, 0);
      },
    );

    await t.test(
      "catch-up backfills a pre-index projection before serving and a cold rebuild discards dirty rows",
      async () => {
        await clearTables();
        const rootDir = join(fixture.root, "workspace-timeline"),
          repoId = "pg-artifact-timeline",
          storage = {
            backend: "postgres" as const,
            connectionString: fixture.connectionString,
            materialize: false,
            scope: { tenantId: "t", projectId: "p", policyEpoch: 1 },
          },
          target = "tasks/task-artifact-fixture/artifacts/parity.md",
          open = () => {
            const store = makeTaskEventStore({ repoId, rootDir, storage }),
              projection = makeTaskProjection({ rootDir, eventStore: store, storage });
            return { store, projection };
          };
        const first = open();
        try {
          first.store.append(docBundle(first.store, "# Parity artifact\n", 1, "artifact-one", target));
          const page = first.projection.readArtifactTimelinePage({ kind: "md", limit: 10 });
          assert.deepEqual(
            page.rows.map(({ relative }) => relative),
            ["artifacts/parity.md"],
          );
          assert.deepEqual(page.counts, { html: 0, md: 1, raw: 0 });
        } finally {
          first.projection.close();
          await first.store.drain();
        }
        await client.query(
          `INSERT INTO ha_artifact_documents
           (tenant_id, project_id, policy_epoch, all_readers, reader, readers, path, package_dir, relative, kind, sort_ms, occurred_at, size_bytes)
         VALUES ('t','p',1,true,'','{}','tasks/task-x/artifacts/bogus.html','task-x','artifacts/bogus.html','html',-1,'2026-08-01T00:00:00.000Z',7)`,
        );
        await client.query("UPDATE ha_artifact_counts SET total=99 WHERE kind='md'");
        await client.query("UPDATE ha_projection_meta SET artifact_index_version=0");
        const second = open();
        try {
          second.projection.catchUp();
          const repaired = second.projection.readArtifactTimelinePage({ kind: "md", limit: 10 });
          assert.deepEqual(
            repaired.rows.map(({ relative }) => relative),
            ["artifacts/parity.md"],
          );
          assert.deepEqual(repaired.counts, { html: 0, md: 1, raw: 0 });
          assert.equal(second.projection.readArtifactTimelinePage({ kind: "html", limit: 10 }).rows.length, 0);
        } finally {
          second.projection.close();
          await second.store.drain();
        }
        await client.query(
          `INSERT INTO ha_artifact_documents
           (tenant_id, project_id, policy_epoch, all_readers, reader, readers, path, package_dir, relative, kind, sort_ms, occurred_at, size_bytes)
         VALUES ('t','p',1,true,'','{}','tasks/task-x/artifacts/bogus.html','task-x','artifacts/bogus.html','html',-1,'2026-08-01T00:00:00.000Z',7)`,
        );
        await client.query("UPDATE ha_artifact_counts SET total=99 WHERE kind='md'");
        const third = open();
        try {
          assert.equal(third.projection.readArtifactTimelinePage({ kind: "html", limit: 10 }).rows.length, 1);
          third.projection.rebuild();
          const rebuilt = third.projection.readArtifactTimelinePage({ kind: "md", limit: 10 });
          assert.deepEqual(
            rebuilt.rows.map(({ relative }) => relative),
            ["artifacts/parity.md"],
          );
          assert.deepEqual(rebuilt.counts, { html: 0, md: 1, raw: 0 });
          assert.equal(third.projection.readArtifactTimelinePage({ kind: "html", limit: 10 }).rows.length, 0);
        } finally {
          third.projection.close();
          await third.store.drain();
        }
      },
    );

    await t.test("retirement, reclassification, sparse readers, binary/non-BMP order, and union cap", async () => {
      await clearTables();
      const scope = { ...base, readers: ["a"] },
        target = "tasks/pkg-a/artifacts/report.html";
      await projectPgArtifactDocument(client, scope, target, html, "2026-08-01T00:00:00.000Z");
      await projectPgArtifactDocument(client, scope, target, markdown, "2026-08-02T00:00:00.000Z");
      assert.deepEqual((await readPgArtifactTimeline(client, scope, { kind: "html", limit: 10 })).counts, {
        html: 0,
        md: 1,
        raw: 0,
      });
      await flushPgArtifactDocuments(client, scope, [artifactRetirementEntry(target)!]);
      assert.deepEqual((await readPgArtifactTimeline(client, scope, { kind: "md", limit: 10 })).counts, {
        html: 0,
        md: 0,
        raw: 0,
      });

      await clearTables();
      const occurredAt = "2026-08-01T00:00:00.000Z",
        names = ["Z.html", "a.html", "Ä.html", "ä.html", "A.html", "z.html"];
      for (const name of names)
        await projectPgArtifactDocument(
          client,
          { ...base, readers: [] },
          `tasks/pkg-a/artifacts/${name}`,
          html,
          occurredAt,
        );
      const seen: string[] = [];
      let cursor: { occurredAt: string; relative: string; packageDir: string } | undefined;
      for (let page = 0; page < names.length + 1; page += 1) {
        const read = await readPgArtifactTimeline(
          client,
          { ...base, readers: [] },
          { kind: "html", limit: 2, ...(cursor ? { after: cursor } : {}) },
        );
        seen.push(...read.rows.map(({ relative }) => relative));
        if (!read.hasMore) break;
        const last = read.rows.at(-1)!;
        cursor = { occurredAt: last.occurredAt, relative: last.relative, packageDir: last.packageDir };
      }
      assert.deepEqual(seen, names.map((name) => `artifacts/${name}`).sort(byCodePoint));

      await clearTables();
      await projectPgArtifactDocument(
        client,
        { ...base, readers: ["*"] },
        "tasks/pkg-a/artifacts/star.html",
        html,
        "2026-08-01T00:00:00.000Z",
      );
      await projectPgArtifactDocument(
        client,
        { ...base, readers: ["a"] },
        "tasks/pkg-a/artifacts/a.html",
        html,
        "2026-08-02T00:00:00.000Z",
      );
      const literalStar = await readPgArtifactTimeline(
        client,
        { ...base, readers: ["*"] },
        { kind: "html", limit: 10 },
      );
      assert.deepEqual(
        literalStar.rows.map(({ relative }) => relative),
        ["artifacts/star.html"],
      );
      assert.deepEqual(literalStar.counts, { html: 1, md: 0, raw: 0 });

      await clearTables();
      const entries = Array.from({ length: ARTIFACT_TIMELINE_COUNT_CAP + 1 }, (_, index) => ({
        path: `tasks/pkg-a/artifacts/doc-${String(index).padStart(4, "0")}.html`,
        readers: ["a"],
        kind: "html" as const,
        sortMs: -Date.parse(occurredAt),
        occurredAt,
        sizeBytes: 7,
      }));
      await flushPgArtifactDocuments(client, { ...base, readers: ["a"] }, entries);
      assert.equal(
        (await readPgArtifactTimeline(client, { ...base, readers: ["a"] }, { kind: "html", limit: 1 })).counts.html,
        ARTIFACT_TIMELINE_COUNT_CAP + 1,
      );
      assert.equal(
        (await readPgArtifactTimeline(client, { ...base, readers: ["a", "b"] }, { kind: "html", limit: 1 })).counts
          .html,
        ARTIFACT_TIMELINE_COUNT_CAP,
      );

      await clearTables();
      const nonBmp = [
        { name: "a.html", reader: "r1" },
        { name: "\uE000.html", reader: "r1" },
        { name: "\uFFFF.html", reader: "r2" },
        { name: "\u{10000}.html", reader: "r1" },
      ];
      for (const document of nonBmp)
        await projectPgArtifactDocument(
          client,
          { ...base, readers: [document.reader] },
          `tasks/pkg-a/artifacts/${document.name}`,
          html,
          occurredAt,
        );
      const nonBmpSeen: string[] = [];
      let nbCursor: { occurredAt: string; relative: string; packageDir: string } | undefined;
      for (let page = 0; page < nonBmp.length; page += 1) {
        const read = await readPgArtifactTimeline(
          client,
          { ...base, readers: ["r1", "r2"] },
          { kind: "html", limit: 2, ...(nbCursor ? { after: nbCursor } : {}) },
        );
        nonBmpSeen.push(...read.rows.map(({ relative }) => relative));
        if (!read.hasMore) break;
        const last = read.rows.at(-1)!;
        nbCursor = { occurredAt: last.occurredAt, relative: last.relative, packageDir: last.packageDir };
      }
      assert.deepEqual(nonBmpSeen, nonBmp.map(({ name }) => `artifacts/${name}`).sort(byCodePoint));
    });
  } finally {
    await fixture.pool.end();
    await fixture.close();
  }
});
