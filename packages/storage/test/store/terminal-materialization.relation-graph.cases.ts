// Consolidated test case bodies from packages/storage/test/store/relation-graph-projection.test.ts (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readLegacyMigrationSource } from "../../src/index.ts";
import { withTempStore, withTempStoreAsync } from "./helpers.ts";
import {
  accepted,
  actor,
  applyDecision,
  applyFact,
  claim,
  compileCurrent,
  decisionProjectionDatabase,
  fact,
  git,
  projectionFixture,
  proposal,
  related,
  relation,
  taskCreated,
  testReadinessSource,
  writeColdHistory,
  writeLegacyFactEvent,
} from "./relation-graph-projection.fixtures.ts";
import { assertPerformanceBudget } from "../../../../tools/fixtures/performance-budget.ts";
import { DatabaseSync } from "node:sqlite";
import { decisionReviewState } from "@harness-anything/kernel/internal/ports/decision-projection-model.ts";
import { compileDecisionWrite, decisionWritePlan, renderDecisionDocument, sha256Text } from "@harness-anything/kernel";
import { projectDecisionReadiness } from "../../src/projection/decision-readiness-projection.ts";
import { readDecisionDocumentState, reduceDecisionEvent } from "../../src/projection/decision-event-projection.ts";
import { execFileSync } from "node:child_process";
import {
  deriveRelationId,
  type EntityRelationRecord,
} from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import {
  compileRelationCreatedEvent,
  type RelationEventV1,
  relationEventWritePlan,
} from "@harness-anything/kernel/internal/domain/relation-event.ts";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import type { FactEventDraftV1 } from "@harness-anything/kernel/internal/domain/fact-event.ts";
import type { TaskEventV1 } from "@harness-anything/kernel/internal/domain/task-lifecycle-event.ts";
import type { TaskV2 } from "@harness-anything/kernel/internal/domain/task.ts";
import { blockingOf } from "@harness-anything/kernel/internal/domain/task-blocking.ts";
import type { DecisionEventDraftV1 } from "@harness-anything/kernel/internal/domain/decision-event-types.ts";
import { refreshDirtyRelationFreshness } from "../../src/projection/relation-freshness-maintenance.ts";

type Wave15CaseFn = (t: TestContext) => void | Promise<void>;

export function createRelationGraphProjectionCases() {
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

  case0 = () => {
    withTempStore((rootDir) => {
      for (const [id, scope] of [
        ["dec_INLINE", '{modules: ["kernel"], productLines: ["core"], actions: ["pr-merge","*"]}'],
        ["dec_BLOCK", null],
        ["dec_CANONICAL", '{"actions":["runtime-run"],"modules":["kernel"],"productLines":["core"]}'],
        ["dec_LEGACY", '{modules: ["cli"], productLines: []}'],
      ] as const) {
        const dir = path.join(rootDir, "harness", "decisions", `decision-${id}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          path.join(dir, "decision.md"),
          `---\nschema: decision-package/v1\ndecision_id: ${id}\nstate: in_effect\n${scope === null ? 'applies_to:\n  modules: ["storage"]\n  productLines: []\n  actionScopes: ["task-submit"]\n' : `applies_to: ${scope}\n`}---\n# Policy\n`,
        );
      }
      const rows = readLegacyMigrationSource(rootDir).decisions;
      assert.deepEqual(
        rows.map(({ decisionId, moduleKeys, productLineKeys, actionKeys }) => [
          decisionId,
          moduleKeys,
          productLineKeys,
          actionKeys,
        ]),
        [
          ["dec_BLOCK", ["storage"], [], ["task-submit"]],
          ["dec_CANONICAL", ["kernel"], ["core"], ["runtime-run"]],
          ["dec_INLINE", ["kernel"], ["core"], ["pr-merge", "*"]],
          ["dec_LEGACY", ["cli"], [], undefined],
        ],
      );
    });
  };

  case1 = () => {
    withTempStore((rootDir) => {
      const factRef = "fact/F-DEADBEEF",
        migratedRef = "fact/F-ABCDEFGH";
      writeColdHistory(
        rootDir,
        relation({ source: "decision/dec_COLD/C1", target: factRef, type: "evidenced-by" }),
        relation({ source: "decision/dec_COLD/CH1", target: "task/task-cold", type: "derives" }),
        relation({ source: factRef, target: migratedRef, type: "supersedes-fact" }),
      );
      const firstTaskRoot = path.join(rootDir, "harness/tasks/task-cold"),
        secondTaskRoot = path.join(rootDir, "harness/tasks/task-second");
      mkdirSync(secondTaskRoot, { recursive: true });
      writeFileSync(
        path.join(secondTaskRoot, "INDEX.md"),
        readFileSync(path.join(firstTaskRoot, "INDEX.md"), "utf8").replaceAll("task-cold", "task-second"),
      );
      writeFileSync(
        path.join(secondTaskRoot, "facts.md"),
        readFileSync(path.join(firstTaskRoot, "facts.md"), "utf8").replace(
          "Cold rebuild evidence",
          "Second source observation",
        ),
      );
      for (const [revision, taskId] of [
        [20, "task-cold"],
        [21, "task-second"],
      ] as const)
        writeLegacyFactEvent(rootDir, {
          ...fact(revision),
          eventId: `event-collision-${taskId}`,
          opId: `op-collision-${taskId}`,
          taskId,
          factId: "F-C0FFEE00",
          payload: { ...fact(revision).payload, statement: `${taskId} event observation` },
        });

      const source = readLegacyMigrationSource(rootDir);
      assert.deepEqual(
        source.facts
          .filter(({ factId }) => factId === "F-DEADBEEF")
          .map(({ taskId }) => taskId)
          .sort(),
        ["task-cold", "task-second"],
      );
      assert.deepEqual(
        source.facts
          .filter(({ factId }) => factId === "F-C0FFEE00")
          .map(({ taskId }) => taskId)
          .sort(),
        ["task-cold", "task-second"],
      );
    });
  };

  case2 = () => {
    withTempStore((rootDir) => {
      const legacyEvidence = relation({
        source: "decision/dec_COLD/C1",
        target: "fact/F-DEADBEEF",
        type: "supports",
      });
      writeColdHistory(
        rootDir,
        legacyEvidence,
        relation({ source: "decision/dec_COLD/CH1", target: "task/task-cold", type: "derives" }),
        relation({ source: "fact/F-DEADBEEF", target: "fact/F-ABCDEFGH", type: "supersedes-fact" }),
      );
      const migration = readLegacyMigrationSource(rootDir);
      assert.equal(
        migration.truth.edges.some(
          ({ sourceRef, targetRef, relationType }) =>
            sourceRef === legacyEvidence.source &&
            targetRef === legacyEvidence.target &&
            relationType === "evidenced-by",
        ),
        true,
      );
    });
  };

  {
    // Consolidated from packages/storage/test/store/relation-graph-projection-decision-readiness.test.ts

    case3 = () => {
      withTempStore((rootDir) => {
        const fixture = projectionFixture(rootDir),
          id = "dec_LIST_UPGRADE";
        try {
          applyDecision(fixture, proposal(1, id));
          const before = fixture.projection.readDecision(id),
            decision = before.decision;
          assert.ok(decision?.body?.body);
          assert.equal(before.watermark, 1);
          fixture.projection.close();

          const legacy = new DatabaseSync(fixture.projection.path);
          try {
            legacy.exec(`ALTER TABLE decision DROP COLUMN list_options_json;
            ALTER TABLE decision DROP COLUMN review_summary_json;
            UPDATE projection_meta SET schema_version=38;
            CREATE TRIGGER fail_review_backfill BEFORE UPDATE ON decision
            BEGIN SELECT RAISE(ABORT, 'injected review backfill failure'); END;`);
            // This fixture has blobs and a head but no readable event history to rebuild from.
            assert.throws(() => fixture.reopen(), /injected review backfill failure/);
            assert.equal(legacy.prepare("SELECT schema_version FROM projection_meta").get()?.schema_version, 38);
            legacy.exec("DROP TRIGGER fail_review_backfill");

            const reopened = fixture.reopen();
            try {
              assert.deepEqual(reopened.readDecision(id), before);
              const summary = reopened.listDecisions({}, "summary").decisions[0],
                review = reopened.listDecisions({}, "review").decisions[0];
              assert.ok(review);
              assert.equal(review.body, null);
              assert.deepEqual(summary?.chosen, decision.chosen);
              assert.deepEqual(summary?.rejected, decision.rejected);
              for (const requirement of ["all", "medium_and_high", "high", "off"] as const)
                assert.deepEqual(decisionReviewState(review, requirement), decisionReviewState(decision, requirement));
            } finally {
              reopened.close();
            }
          } finally {
            legacy.close();
          }
        } finally {
          fixture.projection.close();
        }
      });
    };

    case4 = () => {
      withTempStore((rootDir) => {
        const fixture = projectionFixture(rootDir),
          id = "dec_PRE_TM_V38";
        try {
          applyDecision(fixture, proposal(1, id));
          const before = fixture.projection.readDecision(id),
            decision = before.decision;
          assert.ok(decision?.body?.body);
          fixture.projection.close();

          const legacy = new DatabaseSync(fixture.projection.path);
          try {
            legacy.exec(`DROP TABLE materialization_hold;
            DROP TABLE document_history;
            DELETE FROM projection_maintenance WHERE key IN ('terminal-materialization-v2', 'terminal-materialization-history-v1');
            ALTER TABLE decision DROP COLUMN list_options_json;
            ALTER TABLE decision DROP COLUMN review_summary_json;
            UPDATE projection_meta SET schema_version=38;`);
          } finally {
            legacy.close();
          }

          // Fixture has blobs and head but no readable event history to rebuild from, so this proves in-place upgrade.
          const reopened = fixture.reopen();
          try {
            assert.deepEqual(reopened.readDecision(id), before);
            const summary = reopened.listDecisions({}, "summary").decisions[0],
              review = reopened.listDecisions({}, "review").decisions[0];
            assert.ok(review);
            assert.deepEqual(summary?.chosen, decision.chosen);
            assert.deepEqual(summary?.rejected, decision.rejected);
            for (const requirement of ["all", "medium_and_high", "high", "off"] as const)
              assert.deepEqual(decisionReviewState(review, requirement), decisionReviewState(decision, requirement));
          } finally {
            reopened.close();
          }
        } finally {
          fixture.projection.close();
        }
      });
    };

    case5 = () => {
      withTempStore((rootDir) => {
        git(rootDir, "init");
        git(rootDir, "config", "user.name", "Fixture");
        git(rootDir, "config", "user.email", "fixture@example.test");
        mkdirSync(path.join(rootDir, "packages/kernel"), { recursive: true });
        writeFileSync(path.join(rootDir, "packages/kernel/index.ts"), "export const ready = true;\n");
        git(rootDir, "add", ".");
        git(rootDir, "commit", "-m", "base", {
          GIT_AUTHOR_DATE: "2026-08-01T00:00:00Z",
          GIT_COMMITTER_DATE: "2026-08-01T00:00:00Z",
        });
        const base = git(rootDir, "rev-parse", "HEAD"),
          decision = {
            decisionId: "dec_READY",
            proposedAt: "2026-08-02T00:00:00.000Z",
            appliesTo: { modules: ["kernel"], productLines: [] },
          };
        const source = testReadinessSource();
        let readiness = projectDecisionReadiness({ rootDir, commitSha: base, decisions: [decision] }, source)[0]!;
        assert.equal(readiness.appliesToDrift.state, "clear");
        assert.equal(readiness.conflictMarker.state, "clear");
        writeFileSync(path.join(rootDir, "packages/kernel/index.ts"), "<<<<<<< local\n=======\n>>>>>>> remote\n");
        readiness = projectDecisionReadiness({ rootDir, commitSha: base, decisions: [decision] }, source)[0]!;
        assert.equal(readiness.conflictMarker.state, "clear", "uncommitted worktree markers are not canonical truth");
        git(rootDir, "add", ".");
        git(rootDir, "commit", "-m", "canonical conflict", {
          GIT_AUTHOR_DATE: "2026-08-03T00:00:00Z",
          GIT_COMMITTER_DATE: "2026-08-03T00:00:00Z",
        });
        const head = git(rootDir, "rev-parse", "HEAD");
        readiness = projectDecisionReadiness({ rootDir, commitSha: head, decisions: [decision] }, source)[0]!;
        assert.equal(readiness.appliesToDrift.state, "drift");
        assert.deepEqual(readiness.appliesToDrift.paths, ["packages/kernel/index.ts"]);
        assert.equal(readiness.conflictMarker.state, "conflict");
        assert.deepEqual(readiness.conflictMarker.paths, ["packages/kernel/index.ts"]);
        const unknown = projectDecisionReadiness(
          {
            rootDir,
            commitSha: head,
            decisions: [
              {
                ...decision,
                appliesTo: { modules: ["missing-module"], productLines: [] },
              },
            ],
          },
          source,
        )[0]!;
        assert.equal(unknown.appliesToDrift.state, "unknown");
        assert.equal(unknown.conflictMarker.state, "unknown");
      });
    };

    case6 = () => {
      const calls: string[][] = [];
      const source = {
          run: (_rootDir: string, args: readonly string[]) => {
            calls.push([...args]);
            return {
              ok: true,
              stdout: args[0] === "ls-tree" ? "packages/kernel/index.ts" : "",
            };
          },
        },
        count = 570;
      const decisions = Array.from({ length: count }, (_, index) => ({
        decisionId: `dec_SCALE_${index}`,
        proposedAt: new Date(Date.UTC(2026, 7, 1) + index * 1_000).toISOString(),
        appliesTo: { modules: ["kernel"], productLines: [] },
      }));
      const readiness = projectDecisionReadiness({ rootDir: "/fixture", commitSha: "a".repeat(40), decisions }, source);
      assert.equal(readiness.length, count);
      assert.equal(
        readiness.every((row) => row.appliesToDrift.state === "clear" && row.conflictMarker.state === "clear"),
        true,
      );
      assert.equal(
        calls.length,
        3,
        `readiness opened ${calls.length} Git processes for ${count} decisions sharing one canonical scope`,
      );
    };

    case7 = () => {
      const commitSha = "a".repeat(40);
      const first = "2026-08-02T00:00:00Z",
        newest = "2026-08-05T00:00:00Z";
      const files = ["lib-old/other", "packages/lib/z", "lib.ts", "lib/config/a", "lib/config/b", "lib-elsewhere/x"];
      const lines = (file: string) =>
        ["<<<<<<<", "=======", ">>>>>>>"].map((marker, index) => `${commitSha}:${file}:${index + 1}:${marker}`);
      const source = {
        run: (_rootDir: string, [command]: readonly string[]) => ({
          ok: true,
          stdout:
            command === "ls-tree"
              ? files.join("\n")
              : command === "log"
                ? `\x1e${first}\nlib/config/b\n\x1e${newest}\nlib/deleted\npackages/lib/z\nlib/config/a\nlib/config/b\nlib-elsewhere/x\nlib.ts`
                : [
                    ...lines("lib/config/b"),
                    ...lines("packages/lib/z"),
                    ...lines("lib-elsewhere/x"),
                    "lib/config/a:7:<<<<<<<",
                  ].join("\n"),
        }),
      };
      const decisions = [
        ["lib", "./lib/config/", "packages\\lib", "lib.ts", "missing"],
        ["lib/config/b"],
        ["lib/deleted", "../lib"],
        ["lib-old"],
        ["lib/config/a", "missing"],
        ["lib", "lib/config", "packages/lib"],
      ].map((modules, index) => ({
        decisionId: `dec_${index}`,
        proposedAt: index === 3 ? first : index >= 4 ? "invalid" : newest,
        appliesTo: { modules, productLines: [] },
      }));
      const result = projectDecisionReadiness({ rootDir: "/fixture", commitSha, decisions }, source);
      assert.deepEqual(
        result.map(({ appliesToDrift, conflictMarker }) => [
          appliesToDrift.state,
          appliesToDrift.paths,
          appliesToDrift.lastCommitAt,
          conflictMarker.state,
          conflictMarker.paths,
        ]),
        [
          [
            "drift",
            ["lib.ts", "lib/config/a", "lib/config/b", "packages/lib/z"],
            first,
            "conflict",
            ["lib/config/b", "packages/lib/z"],
          ],
          ["drift", ["lib/config/b"], first, "conflict", ["lib/config/b"]],
          ["unknown", [], null, "unknown", []],
          ["clear", ["lib-old"], null, "clear", ["lib-old"]],
          ["unknown", [], null, "unknown", []],
          ["unknown", [], null, "conflict", ["lib/config/b", "packages/lib/z"]],
        ],
      );
      assert.equal(
        result[2]?.appliesToDrift.summary,
        "Unresolved canonical applies_to module(s): lib/deleted, ../lib.",
      );
      assert.equal(result[4]?.conflictMarker.summary, "Unresolved canonical applies_to module(s): missing.");
    };

    case8 = () => {
      const first = "2026-08-02T00:00:00Z",
        since = "2026-08-03T00:00:00Z";
      const [row] = projectDecisionReadiness(
        {
          rootDir: "/fixture",
          commitSha: "a".repeat(40),
          decisions: [{ decisionId: "d", proposedAt: since, appliesTo: { modules: ["src"], productLines: [] } }],
        },
        {
          run: (_, [cmd]) => ({
            ok: true,
            stdout:
              cmd === "ls-tree"
                ? "src/file"
                : cmd === "log"
                  ? `\x1e${first}\nsrc/file\n\x1e2026-08-01T00:00:00Z\nsrc/file\n\x1e${since}\nsrc/file`
                  : "",
          }),
        },
      );
      assert.deepEqual(row?.appliesToDrift.paths, ["src/file"]);
      assert.equal(row?.appliesToDrift.lastCommitAt, first);
    };

    case9 = (t) => {
      const moduleName = (index: number) => `packages/module-${index}`;
      const files = Array.from({ length: 5_000 }, (_, index) => `${moduleName(index % 50)}/file-${index}.ts`);
      const timestamp = "2026-08-05T00:00:00Z";
      const log = Array.from({ length: 12 }, () => `\x1e${timestamp}\n${files.join("\n")}\n`).join("");
      const decisions = Array.from({ length: 800 }, (_, index) => ({
        decisionId: `dec_${index}`,
        proposedAt: new Date(Date.parse(timestamp) - index * 1_000).toISOString(),
        appliesTo: { modules: [moduleName(index % 50), moduleName((index + 1) % 50)], productLines: [] },
      }));
      const tree = files.join("\n");
      const source = {
        run: (_rootDir: string, [command]: readonly string[]) => ({
          ok: true,
          stdout: command === "ls-tree" ? tree : command === "log" ? log : "",
        }),
      };

      const wallStart = performance.now(),
        cpuStart = process.cpuUsage();
      const readiness = projectDecisionReadiness({ rootDir: "/fixture", commitSha: "a".repeat(40), decisions }, source);
      const cpu = process.cpuUsage(cpuStart),
        cpuMs = (cpu.user + cpu.system) / 1_000;
      t.diagnostic(
        `readiness calculation: ${cpuMs.toFixed(2)} ms CPU, ${(performance.now() - wallStart).toFixed(2)} ms wall`,
      );
      assertPerformanceBudget(cpuMs, 100, `readiness calculation used ${cpuMs.toFixed(2)} ms CPU (budget: 100 ms)`);
      assert.equal(readiness.length, 800);
      assert.ok(
        readiness.every(
          ({ appliesToDrift }) => appliesToDrift.state === "drift" && appliesToDrift.paths.length === 200,
        ),
      );
    };

    case10 = () => {
      withTempStore((rootDir) => {
        const fixture = projectionFixture(rootDir),
          draft = proposal(1, "dec_LEGACY_RENDER"),
          compiled = compileDecisionWrite({
            decisionReviewRequirement: "off",
            event: draft,
            currentDecision: null,
            currentRelations: [],
            currentDocument: null,
          });
        // Stand in for a document written by an older renderer: strip a frontmatter line today's renderer always emits.
        const legacyBody = compiled.body.replace(/^provenance: .*\n/mu, "");
        assert.notEqual(
          legacyBody,
          compiled.body,
          "fixture must actually differ from what the current renderer produces",
        );
        const legacySha = sha256Text(legacyBody),
          legacySize = Buffer.byteLength(legacyBody, "utf8");
        const event = {
          ...compiled.event,
          payload: {
            ...compiled.event.payload,
            decisionDocumentClaim: {
              ...compiled.event.payload.decisionDocumentClaim,
              sha256: legacySha,
              size: legacySize,
            },
          },
        };
        fixture.blobs.set(legacySha, Buffer.from(legacyBody, "utf8"));
        fixture.appendEvent(event);
        fixture.projection.apply(event, decisionWritePlan(event));
        assert.equal(
          fixture.projection.readDecision("dec_LEGACY_RENDER").decision?.decisionId,
          "dec_LEGACY_RENDER",
          "a historical document must replay even though the renderer has since evolved",
        );
      });
    };

    case11 = () => {
      withTempStore((rootDir) => {
        const fixture = projectionFixture(rootDir),
          draft = proposal(1, "dec_EXACT"),
          compiled = compileDecisionWrite({
            decisionReviewRequirement: "off",
            event: draft,
            currentDecision: null,
            currentRelations: [],
            currentDocument: null,
          });
        assert.throws(() => fixture.projection.apply(compiled.event), /write plan/u);
        assert.equal(fixture.projection.readDecision("dec_EXACT").decision, null);
        applyDecision(fixture, draft);
        const next = compileCurrent(fixture, accepted(2, "dec_EXACT")),
          tampered = {
            ...next.event,
            payload: {
              ...next.event.payload,
              judgmentConsent: {
                ...next.event.payload.judgmentConsent,
                machineDigest: `sha256:${"0".repeat(64)}` as const,
              },
            },
          },
          stale = {
            ...next.event,
            payload: { ...next.event.payload, baseDocumentSha256: "0".repeat(64) },
          };
        fixture.blobs.set(next.blobs[0].sha256, Buffer.from(next.body));
        assert.throws(() => fixture.projection.apply(tampered, decisionWritePlan(tampered)), /machine content cut/u);
        assert.throws(() => fixture.projection.apply(stale, decisionWritePlan(stale)), /base.*mismatch/u);
        assert.equal(fixture.projection.readDecision("dec_EXACT").decision?.state, "proposed");
      });
    };

    case12 = () => {
      const draft = proposal(1, "dec_ORDER"),
        numbered = (prefix: string) => Array.from({ length: 10 }, (_, index) => `${prefix}${index + 1}`),
        event: typeof draft = {
          ...draft,
          payload: {
            ...draft.payload,
            chosen: numbered("CH").map((id) => ({ id, text: `Chosen ${id}` })),
            rejected: numbered("RJ").map((id) => ({
              id,
              text: `Rejected ${id}`,
              whyNot: `Why not ${id}`,
            })),
            claims: numbered("C").map((id) => ({
              id,
              text: `Claim ${id}`,
              loadBearing: true,
            })),
          },
        },
        compiled = compileDecisionWrite({
          decisionReviewRequirement: "off",
          event,
          currentDecision: null,
          currentRelations: [],
          currentDocument: null,
        }),
        db = decisionProjectionDatabase();
      try {
        reduceDecisionEvent(db, compiled.event);
        const state = readDecisionDocumentState(db, event.decisionId);
        assert.ok(state);
        assert.deepEqual(
          state.chosen.map(({ id }) => id),
          numbered("CH"),
        );
        assert.deepEqual(
          state.rejected.map(({ id }) => id),
          numbered("RJ"),
        );
        assert.deepEqual(
          state.claims.map(({ id }) => id),
          numbered("C"),
        );
        assert.equal(renderDecisionDocument(state, null, event.payload.body), compiled.body);
      } finally {
        db.close();
      }
    };
  }

  {
    // Consolidated from packages/storage/test/store/relation-cycle-rebuild.integration.test.ts

    function initRepo(rootDir: string): void {
      const git = (...args: readonly string[]) =>
        execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      git("init", "--quiet");
      git("config", "user.name", "Relation Cycle Audit Test");
      git("config", "user.email", "relation-cycle-audit@example.invalid");
      writeFileSync(path.join(rootDir, "README.md"), "# Fixture\n");
      git("add", "README.md");
      git("commit", "--quiet", "-m", "fixture base");
    }

    function cycleEvent(input: {
      readonly source: string;
      readonly target: string;
      readonly relationType: "depends-on" | "supersedes";
      readonly revision: number;
    }) {
      const identity = {
          source: input.source,
          target: input.target,
          type: input.relationType,
          direction: "directed" as const,
        },
        relationId = deriveRelationId(identity);
      return {
        relationId,
        event: compileRelationCreatedEvent({
          record: {
            relation_id: relationId,
            ...identity,
            origin: "declared",
            rationale: "Legacy edge persisted before typed cycle admission.",
            state: "active",
            targetObservedVersion: null,
          },
          actor: { principal: { personId: "relation-cycle-audit" }, executor: null },
          source: "local",
          opId: `op-${relationId}`,
          occurredAt: "2026-10-25T00:00:00.000Z",
          workspaceRevision: input.revision,
        }),
      };
    }

    case13 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        initRepo(rootDir);
        const repoId = "relation-cycle-rebuild",
          eventStore = makeTaskEventStore({ repoId, rootDir }),
          first = cycleEvent({
            source: "task/task_cycle_a",
            target: "task/task_cycle_b",
            relationType: "depends-on",
            revision: 1,
          }),
          second = cycleEvent({
            source: "task/task_cycle_b",
            target: "task/task_cycle_a",
            relationType: "depends-on",
            revision: 2,
          });
        for (const { event } of [first, second])
          eventStore.append({ event, plan: relationEventWritePlan(event), blobs: [] });

        const projection = makeTaskProjection({ rootDir, eventStore });
        try {
          const receipt = projection.rebuild();
          assert.equal(receipt.watermark, 2);
          assert.deepEqual(receipt.relationCycleAudit, {
            scannedEdges: 2,
            issues: [
              {
                code: "relation_cycle_detected",
                relationType: "depends-on",
                nodeRefs: ["task/task_cycle_a", "task/task_cycle_b", "task/task_cycle_a"],
                relationIds: [first.relationId, second.relationId],
              },
            ],
          });
        } finally {
          projection.close();
        }
        assert.equal(eventStore.readHead()?.revision, 2);
      });
    };

    case14 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        initRepo(rootDir);
        const repoId = "relation-acyclic-rebuild",
          eventStore = makeTaskEventStore({ repoId, rootDir }),
          only = cycleEvent({
            source: "task/task_cycle_a",
            target: "task/task_cycle_b",
            relationType: "depends-on",
            revision: 1,
          });
        eventStore.append({ event: only.event, plan: relationEventWritePlan(only.event), blobs: [] });

        const projection = makeTaskProjection({ rootDir, eventStore });
        try {
          assert.deepEqual(projection.rebuild().relationCycleAudit, { scannedEdges: 1, issues: [] });
        } finally {
          projection.close();
        }
      });
    };
  }

  {
    // Consolidated from packages/storage/test/store/relation-depends-on-freshness.test.ts

    function taskTransitioned(revision: number, task: TaskV2, status: TaskV2["status"]): TaskEventV1 {
      return {
        schema: "task-event/v1",
        eventId: `event-${revision}`,
        workspaceRevision: revision,
        opId: `op-transition-${revision}`,
        taskId: task.taskId,
        type: "task_transitioned",
        actor,
        source: "local",
        occurredAt: "2026-08-13T00:00:00.000Z",
        payload: {
          task: { ...task, status },
          mutation: { command: "transition", reason: "fixture advance", fields: ["status"] },
          documentClaims: [],
        },
      } as TaskEventV1;
    }

    function reclassified(revision: number): FactEventDraftV1 {
      return {
        ...fact(revision),
        type: "fact_reclassified",
        payload: { ...fact(revision).payload, domainTypes: ["evidence"], reclassificationRationale: "retag" },
      };
    }

    case15 = () => {
      withTempStore((rootDir) => {
        const fixture = projectionFixture(rootDir),
          apply = (event: TaskEventV1) => {
            fixture.appendEvent(event);
            fixture.projection.apply(event);
          },
          dependsOnEdge = relation({
            source: "task/task_waiting",
            target: "task/task_prerequisite",
            type: "depends-on",
          }),
          evidenceEdge = relation({
            source: "decision/dec_DEP/C1",
            target: "fact/F-DEADBEEF",
            type: "evidenced-by",
          }),
          rowOf = (relationId: string) =>
            fixture.projection.readRelationQuery({}).rows.find((row) => row.relationId === relationId)!;

        // Both tasks and the fact exist before the edges are declared.
        apply(taskCreated(1, "task_waiting"));
        const prerequisite = taskCreated(2, "task_prerequisite");
        apply(prerequisite);
        apply(taskTransitioned(3, prerequisite.payload.task, "active"));
        applyDecision(fixture, proposal(4, "dec_DEP"));
        applyFact(fixture, {
          ...fact(5),
          payload: { ...fact(5).payload, registersDomainType: "evidence" },
        });
        // Edge creation pins the target's then-current version (rev 3 for the task).
        applyDecision(fixture, related(6, "dec_DEP", dependsOnEdge));
        applyDecision(fixture, related(7, "dec_DEP", evidenceEdge));
        applyDecision(fixture, accepted(8, "dec_DEP"));
        // The prerequisite task advances its own version several more times.
        apply(taskTransitioned(9, { ...prerequisite.payload.task, status: "active" }, "blocked"));
        apply(taskTransitioned(10, { ...prerequisite.payload.task, status: "blocked" }, "active"));

        // dec_EB379558A2B33134197859FECF/CH1: task progress does not stale the depends-on edge.
        const edgeRow = rowOf(dependsOnEdge.relation_id);
        assert.equal(edgeRow.freshness, "current");
        // The blocking consumer reads the same edge and keeps the source task blocked.
        const assessment = blockingOf(
          [
            { taskId: "task_waiting", status: "active" },
            { taskId: "task_prerequisite", status: "active" },
          ],
          [edgeRow],
        ).find((entry) => entry.taskId === "task_waiting")!;
        assert.equal(assessment.state, "blocked");
        assert.deepEqual(
          assessment.blockers.map((blocker) => blocker.targetTaskId),
          ["task_prerequisite"],
        );

        // Negative control: a target-anchored evidenced-by edge still goes suspect when the
        // fact's version advances — no other relation type moved to the presence anchor.
        applyFact(fixture, reclassified(11));
        assert.equal(rowOf(evidenceEdge.relation_id).freshness, "suspect");
      });
    };
  }

  {
    // Consolidated from packages/storage/test/store/relation-derives-freshness.test.ts

    function taskTransitioned(revision: number, task: TaskV2, status: TaskV2["status"]): TaskEventV1 {
      return {
        schema: "task-event/v1",
        eventId: `event-${revision}`,
        workspaceRevision: revision,
        opId: `op-transition-${revision}`,
        taskId: task.taskId,
        type: "task_transitioned",
        actor,
        source: "local",
        occurredAt: "2026-08-13T00:00:00.000Z",
        payload: {
          task: { ...task, status },
          mutation: { command: "transition", reason: "fixture advance", fields: ["status"] },
          documentClaims: [],
        },
      } as TaskEventV1;
    }

    function superseded(revision: number, decisionId: string): DecisionEventDraftV1 {
      return {
        ...accepted(revision, decisionId),
        type: "decision_superseded",
        payload: { reason: "Replaced by a later ruling." },
      };
    }

    case16 = () => {
      withTempStore((rootDir) => {
        const fixture = projectionFixture(rootDir),
          apply = (event: TaskEventV1) => {
            fixture.appendEvent(event);
            fixture.projection.apply(event);
          },
          derivesEdge = relation({
            source: "decision/dec_DERIVES/CH1",
            target: "task/task_derives_target",
            type: "derives",
          }),
          refinesEdge = relation({
            source: "decision/dec_DERIVES/CH1",
            target: "decision/dec_OTHER",
            type: "refines",
          }),
          freshnessOf = (relationId: string) =>
            fixture.projection.readRelationQuery({}).rows.find((row) => row.relationId === relationId)?.freshness;

        // The target task exists before the edge and keeps advancing afterwards.
        const created = taskCreated(1, "task_derives_target");
        apply(created);
        apply(taskTransitioned(2, created.payload.task, "active"));
        applyDecision(fixture, proposal(3, "dec_DERIVES"));
        applyDecision(fixture, proposal(4, "dec_OTHER"));
        // Edge creation pins the target's then-current version (rev 2 for the task).
        applyDecision(fixture, related(5, "dec_DERIVES", derivesEdge));
        applyDecision(fixture, related(6, "dec_DERIVES", refinesEdge));
        applyDecision(fixture, accepted(7, "dec_DERIVES"));
        applyDecision(fixture, accepted(8, "dec_OTHER"));
        // The task advances its own version several more times.
        apply(taskTransitioned(9, { ...created.payload.task, status: "active" }, "blocked"));
        apply(taskTransitioned(10, { ...created.payload.task, status: "blocked" }, "done"));

        // dec_D6970DC1303EF90E8B4855FC80/CH1: task progress does not stale the derives edge.
        assert.equal(freshnessOf(derivesEdge.relation_id), "current");
        // refines stays target-anchored: the target decision's revision moved since the pin.
        assert.equal(freshnessOf(refinesEdge.relation_id), "suspect");

        // The source decision being superseded is what stales a derives edge.
        applyDecision(fixture, superseded(11, "dec_DERIVES"));
        assert.equal(freshnessOf(derivesEdge.relation_id), "suspect");

        // A decision event that bumps the target's revision keeps refines suspect — identical
        // to the pre-change target-anchored behavior.
        applyDecision(fixture, claim(12, "dec_OTHER"));
        assert.equal(freshnessOf(refinesEdge.relation_id), "suspect");
      });
    };
  }

  {
    // Consolidated from packages/storage/test/store/relation-freshness-materialization.test.ts

    function created(revision: number, record: EntityRelationRecord): RelationEventV1 {
      const { strength: _strength, ...rest } = record;
      return {
        schema: "relation-event/v1",
        eventId: `event-${revision}`,
        workspaceRevision: revision,
        opId: `op-${revision}`,
        relationId: record.relation_id,
        type: "relation_created",
        actor,
        source: "local",
        occurredAt: "2026-11-06T00:00:00.000Z",
        payload: { relation: { ...rest, targetObservedVersion: null } },
      } as RelationEventV1;
    }

    function transitioned(revision: number, task: TaskV2, status: TaskV2["status"]): TaskEventV1 {
      return {
        schema: "task-event/v1",
        eventId: `event-${revision}`,
        workspaceRevision: revision,
        opId: `op-${revision}`,
        taskId: task.taskId,
        type: "task_transitioned",
        actor,
        source: "local",
        occurredAt: "2026-11-06T00:00:00.000Z",
        payload: {
          task: { ...task, status },
          mutation: { command: "transition", reason: "fixture advance", fields: ["status"] },
          documentClaims: [],
        },
      } as TaskEventV1;
    }

    case17 = () => {
      withTempStore((rootDir) => {
        const fixture = projectionFixture(rootDir),
          apply = (event: TaskEventV1 | RelationEventV1) => {
            fixture.appendEvent(event);
            fixture.projection.apply(event);
          },
          hotTargeted = (["relates", "blocks", "implements", "supports"] as const).map((type) =>
            relation({ source: "task/task_source", target: "task/task_hot", type }),
          ),
          hotPresence = relation({ source: "task/task_source", target: "task/task_hot", type: "depends-on" }),
          cold = (["relates", "blocks"] as const).map((type) =>
            relation({ source: "task/task_source", target: "task/task_cold", type }),
          ),
          // A legal sibling id sharing the cold task's prefix is a different endpoint.
          sibling = (["relates", "blocks", "implements"] as const).map((type) =>
            relation({ source: "task/task_source", target: "task/task_cold-backup", type }),
          );
        apply(taskCreated(1, "task_source"));
        const hot = taskCreated(2, "task_hot");
        apply(hot);
        apply(taskCreated(3, "task_cold"));
        apply(taskCreated(4, "task_cold-backup"));
        let revision = 4;
        for (const record of [...hotTargeted, hotPresence, ...cold, ...sibling]) apply(created(++revision, record));
        const freshnessOf = () =>
          new Map(fixture.projection.readRelationQuery({}).rows.map((row) => [row.relationId, row.freshness]));
        assert.deepEqual(new Set(freshnessOf().values()), new Set(["current"]));

        // The hot target advances: target-anchored edges go suspect, the presence-anchored
        // depends-on stays current, and edges of the untouched cold target keep their value.
        apply(transitioned(revision + 1, hot.payload.task, "active"));
        const after = freshnessOf();
        for (const record of hotTargeted) assert.equal(after.get(record.relation_id), "suspect");
        assert.equal(after.get(hotPresence.relation_id), "current");
        for (const record of cold) assert.equal(after.get(record.relation_id), "current");

        // The freshness filter is a stored-column predicate and pages over exactly the suspect set.
        const suspectIds = hotTargeted.map(({ relation_id }) => relation_id).sort(),
          first = fixture.projection.readRelationQuery({ freshness: "suspect", limit: 3 });
        assert.deepEqual(
          first.rows.map((row) => row.relationId),
          suspectIds.slice(0, 3),
        );
        const second = fixture.projection.readRelationQuery({
          freshness: "suspect",
          limit: 3,
          cursor: first.page!.nextCursor!,
        });
        assert.deepEqual(
          second.rows.map((row) => row.relationId),
          suspectIds.slice(3),
        );
        assert.equal(second.page!.nextCursor, null);
        const path = fixture.projection.path;
        fixture.projection.close();

        // Recompute locates relations through the endpoint indexes: a change to the cold target
        // revisits its two edges, nothing anchored on the hot target, and none of the edges of the
        // `task/task_cold-backup` sibling that shares its prefix.
        const db = new DatabaseSync(path);
        try {
          assert.equal(refreshDirtyRelationFreshness(db), 0);
          db.prepare("UPDATE task_snapshot SET workspace_revision = workspace_revision + 100 WHERE task_id = ?").run(
            "task_cold",
          );
          assert.equal(refreshDirtyRelationFreshness(db), cold.length);
          const stored = new Map(
            (
              db.prepare("SELECT relation_id, freshness FROM relation_edge").all() as {
                relation_id: string;
                freshness: string;
              }[]
            ).map((row) => [row.relation_id, row.freshness]),
          );
          for (const record of cold) assert.equal(stored.get(record.relation_id), "suspect");
          assert.equal(stored.get(hotPresence.relation_id), "current");
          // A non-version column change does not mark the endpoint.
          db.prepare("UPDATE task_snapshot SET updated_at = updated_at WHERE task_id = ?").run("task_hot");
          assert.equal(refreshDirtyRelationFreshness(db), 0);
        } finally {
          db.close();
        }
      });
    };

    case18 = () => {
      withTempStore((rootDir) => {
        const fixture = projectionFixture(rootDir),
          apply = (event: TaskEventV1 | RelationEventV1) => {
            fixture.appendEvent(event);
            fixture.projection.apply(event);
          },
          // More edges than one settle page, so the backlog drains across several committed pages.
          bulk = Array.from({ length: 600 }, (_, index) =>
            relation({ source: `task/task_bulk_${index}`, target: "task/task_hot", type: "relates" }),
          ),
          cold = relation({ source: "task/task_source", target: "task/task_cold", type: "relates" });
        apply(taskCreated(1, "task_hot"));
        apply(taskCreated(2, "task_cold"));
        let revision = 2;
        for (const record of [...bulk, cold]) apply(created(++revision, record));
        const path = fixture.projection.path;
        fixture.projection.close();

        // A previous build writes without maintaining the column: rows it rewrites lose their stored
        // value, and its endpoint writes still fire the persisted triggers into the dirty table.
        const db = new DatabaseSync(path);
        try {
          db.prepare(
            "UPDATE relation_edge SET freshness = NULL, current_target_version = NULL WHERE target_ref = ?",
          ).run("task/task_hot");
          db.prepare("UPDATE task_snapshot SET workspace_revision = workspace_revision + 1000 WHERE task_id = ?").run(
            "task_cold",
          );
          for (let index = 0; index < 600; index += 1)
            db.prepare("INSERT OR IGNORE INTO relation_freshness_dirty(ref) VALUES (?)").run(`task/task_gone_${index}`);
          assert.equal(
            Number((db.prepare("SELECT count(*) AS n FROM relation_freshness_dirty").get() as { n: number }).n),
            601,
          );
        } finally {
          db.close();
        }

        const reopened = fixture.reopen();
        try {
          const rows = new Map(reopened.readRelationQuery({}).rows.map((row) => [row.relationId, row.freshness]));
          for (const record of bulk) assert.equal(rows.get(record.relation_id), "current");
          assert.equal(rows.get(cold.relation_id), "suspect", "the previous build's endpoint change is applied");
          assert.equal(reopened.readRelationQuery({ freshness: "suspect" }).rows.length, 1);
        } finally {
          reopened.close();
        }
        const settled = new DatabaseSync(path);
        try {
          assert.deepEqual(
            {
              ...settled
                .prepare(
                  "SELECT (SELECT count(*) FROM relation_freshness_dirty) AS dirty, " +
                    "(SELECT count(*) FROM relation_edge WHERE freshness IS NULL) AS missing",
                )
                .get(),
            },
            { dirty: 0, missing: 0 },
          );
        } finally {
          settled.close();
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
  };
}
