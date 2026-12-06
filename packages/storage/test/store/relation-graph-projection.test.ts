// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { readLegacyMigrationSource } from "../../src/index.ts";
import { withTempStore } from "./helpers.ts";
import { fact, relation, writeColdHistory, writeLegacyFactEvent } from "./relation-graph-projection.fixtures.ts";

test("cold Decision migration reads action bindings in inline and block scopes", () => {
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
});

test("equal legacy Fact ids in documents and events both reach deterministic migration re-keying", () => {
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
});

test("legacy relation type normalization remains in the migration reader", () => {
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
          sourceRef === legacyEvidence.source && targetRef === legacyEvidence.target && relationType === "evidenced-by",
      ),
      true,
    );
  });
});
