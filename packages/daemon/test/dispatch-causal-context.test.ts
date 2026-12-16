// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import type { TaskProjection } from "@harness-anything/kernel";
import {
  CAUSAL_CONTEXT_MAX_BYTES,
  STANDING_POLICY_MAX_BYTES,
  assembleTaskCausalContext,
  withCrossTaskSurfaceOverlaps,
  withLocalWorktreeCollisions,
} from "../src/daemon-host/dispatch-causal-context.ts";

const cut = (revision = 1) => ({ status: "ready" as const, watermark: revision, sourceRevision: revision });

function stub(overrides: Record<string, unknown> = {}): TaskProjection {
  const projection = {
    readCut: () => cut(),
    readTaskIndex: () => ({ ...cut(), rows: [] }),
    readTaskRelationsByTargets: () => ({ ...cut(), rows: [] }),
    readDecisions: () => ({ ...cut(), decisions: [] }),
    readRelationQuery: () => ({ ...cut(), rows: [] }),
    readDocuments: () => ({ ...cut(), documents: [] }),
    searchFacts: () => ({ ...cut(), facts: [] }),
    readEntityVersionWitness: (entityRef: string) => ({ entityRef, freshness: "current", currentVersion: 1 }),
    read: () => ({ ...cut(), packagePath: "tasks/mock", snapshot: { task: null } }),
    readDocumentMetadata: () => ({ ...cut(), document: { path: "tasks/mock/task_plan.md", workspaceRevision: 1 } }),
    readDocument: () => ({
      ...cut(),
      document: { body: "# Plan\n", workspaceRevision: 1, blobSha256: "a".repeat(64) },
    }),
    ...overrides,
  } as unknown as TaskProjection;
  const readIndex = projection.readTaskIndex;
  return {
    ...projection,
    // The entity query includes the same incoming edges, and readDecisions hydrates
    // owned claim relations in relation-id order on both stores.
    readRelationQuery: (query) => {
      const read = projection.readRelationQuery(query);
      if (!query?.entity) return read;
      const derives = projection.readTaskRelationsByTargets([query.entity], "derives");
      return { ...derives, rows: [...read.rows, ...derives.rows] };
    },
    readDecisions: (ids, withBody) => {
      const read = projection.readDecisions(ids, withBody);
      return {
        ...read,
        decisions: read.decisions.map((decision) => ({
          ...decision,
          relations:
            decision.relations ??
            projection.readRelationQuery({ source: `decision/${decision.decisionId}` }).rows.map((edge) => ({
              relation_id: edge.relationId,
              source: edge.sourceRef,
              target: edge.targetRef,
              type: edge.relationType,
              direction: edge.direction,
              state: edge.state,
              strength: edge.strength,
              origin: edge.origin,
              rationale: edge.rationale,
            })),
        })),
      };
    },
    readTaskIndex: (query) => {
      const read = readIndex(query);
      return {
        ...read,
        rows: read.rows.map((row) => ({ ...row, packagePath: row.packagePath ?? `tasks/${row.taskId}` })),
      };
    },
  } as TaskProjection;
}

/**
 * The grammar every interior line of a <task-context> block obeys: one complete
 * element per line, escaped attributes (`"` `<` `&` never raw), symmetric open
 * and close tags or a self-closing slash. Any subset of these lines parses the
 * same way — that is the determinism contract budget shedding relies on.
 */
function assertLineGrammar(block: string): void {
  const lines = background(block).split("\n");
  assert.ok(lines.length >= 3, "a block needs at least the root pair and a refs line");
  assert.match(lines[0]!, /^<task-context(?: truncated="yes")?>$/u, "root open line");
  assert.equal(lines.at(-1), "</task-context>", "root close line");
  for (const line of lines.slice(1, -1)) {
    assert.match(
      line,
      /^<([a-z-]+)((?: [a-z-]+="[^"]*")*)(?:\/>|>[^<]*<\/\1>)$/u,
      `line is not one complete element: ${line}`,
    );
    assert.doesNotMatch(line, /&(?!amp;|lt;|gt;|quot;)/u, `raw ampersand outside an entity: ${line}`);
  }
}

function background(block: string): string {
  return block.slice(0, block.indexOf("</task-context>") + "</task-context>".length);
}

function backgroundByteLength(block: string): number {
  return Buffer.byteLength(background(block), "utf8");
}

test("a task with no causal neighborhood injects no block", () => {
  assert.equal(assembleTaskCausalContext({ projection: stub(), taskId: "task_lonely" }), null);
});

test("the block carries work, decision, and fact refs at one cut", () => {
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        {
          taskId: "task_root",
          title: "Work goal",
          taskClass: "work",
          parentTaskId: null,
          packagePath: "tasks/root",
        },
        {
          taskId: "task_leaf",
          title: "Leaf",
          taskClass: "standard",
          parentTaskId: "task_root",
          packagePath: "tasks/leaf",
        },
      ],
    }),
    readTaskRelationsByTargets: () => ({
      ...cut(),
      rows: [
        {
          relationId: "rel_1",
          sourceRef: "decision/dec_ABC/CH1",
          targetRef: "task/task_leaf",
          relationType: "derives",
          direction: "directed",
          state: "active",
        },
      ],
    }),
    readDecisions: () => ({
      ...cut(),
      decisions: [
        {
          decisionId: "dec_ABC",
          title: "Completion generalization",
          question: "How are receipts delivered?",
          chosen: [{ id: "CH1", text: "Declarative evidence set", rationale: "Verifiable without merge" }],
          claims: [{ id: "C1", text: "submit supports artifact-only", loadBearing: true }],
        },
      ],
    }),
    readRelationQuery: () => ({
      ...cut(),
      rows: [
        {
          relationId: "rel_2",
          sourceRef: "decision/dec_ABC/C1",
          targetRef: "fact/F-0001",
          relationType: "evidenced-by",
          direction: "directed",
          state: "active",
        },
      ],
    }),
    searchFacts: () => ({
      ...cut(),
      facts: [
        { ref: "fact/F-0001", statement: "submit persists artifact-only receipts", evidenceSource: "packages/x.ts" },
      ],
    }),
    readDocument: () => ({
      ...cut(),
      document: { body: "# Root\n\n## Goal\n\nShip the causal tree.\n\n## Other\n\nignored\n" },
    }),
  });
  const block = assembleTaskCausalContext({ projection, taskId: "task_leaf" });
  assert.ok(block !== null);
  assertLineGrammar(block);
  assert.match(block, /^<task-context>\n/u);
  assert.match(block, /<work ref="task\/task_root">Work goal<\/work>/u);
  assert.match(block, /<goal ref="task\/task_root">Ship the causal tree\.<\/goal>/u);
  assert.match(block, /<decision ref="decision\/dec_ABC" title="Completion generalization"\/>/u);
  assert.match(
    block,
    /<chosen ref="decision\/dec_ABC" anchor="CH1">Declarative evidence set — Verifiable without merge<\/chosen>/u,
  );
  assert.match(block, /<claims ref="decision\/dec_ABC">C1 submit supports artifact-only<\/claims>/u);
  assert.match(block, /^<task-context>\n<note>/u, "the facts note opens the block whenever facts serve");
  assert.match(
    block,
    /<fact ref="fact\/F-0001">submit persists artifact-only receipts \(src:packages\/x.ts\)<\/fact>/u,
  );
  assert.match(block, /<question ref="decision\/dec_ABC">How are receipts delivered\?<\/question>/u);
  assert.match(block, /<refs>task\/task_root decision\/dec_ABC fact\/F-0001<\/refs>/u);
  assert.ok(backgroundByteLength(block) <= CAUSAL_CONTEXT_MAX_BYTES);
});

test("free text is XML-escaped exactly once in elements and attributes", () => {
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        {
          taskId: "task_root",
          title: 'A <B> & "C"',
          taskClass: "work",
          parentTaskId: null,
          packagePath: "tasks/root",
        },
        { taskId: "task_leaf", title: "Leaf", taskClass: "standard", parentTaskId: "task_root" },
      ],
    }),
  });
  const block = assembleTaskCausalContext({ projection, taskId: "task_leaf" });
  assert.ok(block !== null);
  assertLineGrammar(block);
  assert.match(block, /<work ref="task\/task_root">A &lt;B&gt; &amp; &quot;C&quot;<\/work>/u);
  assert.doesNotMatch(block, /<work ref="task\/task_root">A [<>"]|C["<]/u, "raw markup must not ride the text node");
});

test("assembly is deterministic: same projection content renders byte-identical XML", () => {
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        {
          taskId: "task_root",
          title: "Determinism work",
          taskClass: "work",
          parentTaskId: null,
          packagePath: "tasks/r",
        },
        { taskId: "task_leaf", title: "Leaf", taskClass: "standard", parentTaskId: "task_root" },
      ],
    }),
  });
  const first = assembleTaskCausalContext({ projection, taskId: "task_leaf" }),
    second = assembleTaskCausalContext({ projection, taskId: "task_leaf" });
  assert.ok(first !== null && second !== null);
  assert.equal(first, second);
});

test("archived facts leave the injected block while their edges stay canonical", () => {
  const projection = stub({
    readTaskRelationsByTargets: () => ({
      ...cut(),
      rows: [
        {
          relationId: "rel_1",
          sourceRef: "decision/dec_ABC/CH1",
          targetRef: "task/task_leaf",
          relationType: "derives",
          direction: "directed",
          state: "active",
        },
      ],
    }),
    readDecisions: () => ({
      ...cut(),
      decisions: [
        {
          decisionId: "dec_ABC",
          title: "Archive read face",
          question: "",
          chosen: [{ id: "CH1", text: "Archive events retire the document", rationale: "" }],
          claims: [{ id: "C1", text: "archived facts leave the injection", loadBearing: true }],
        },
      ],
    }),
    readRelationQuery: () => ({
      ...cut(),
      rows: [
        {
          relationId: "rel_2",
          sourceRef: "decision/dec_ABC/C1",
          targetRef: "fact/F-ARCHIVE1",
          relationType: "evidenced-by",
          direction: "directed",
          state: "active",
        },
        {
          relationId: "rel_3",
          sourceRef: "decision/dec_ABC/C1",
          targetRef: "fact/F-STANDING",
          relationType: "evidenced-by",
          direction: "directed",
          state: "active",
        },
      ],
    }),
    searchFacts: () => ({
      ...cut(),
      facts: [
        {
          ref: "fact/F-ARCHIVE1",
          statement: "archived bookkeeping noise",
          evidenceSource: "packages/x.ts",
          archived: true,
        },
        { ref: "fact/F-STANDING", statement: "still load-bearing", evidenceSource: "packages/y.ts" },
      ],
    }),
  });
  const block = assembleTaskCausalContext({ projection, taskId: "task_leaf" });
  assert.ok(block !== null, "a deriving decision must produce a block");
  assert.doesNotMatch(block, /F-ARCHIVE1/u, "archived fact refs must leave the whole block, refs line included");
  assert.match(block, /<fact ref="fact\/F-STANDING">still load-bearing/u);
});

test("a cut advancing mid-read is rejected instead of serving a mixed view", () => {
  let reads = 0;
  const projection = stub({
    readTaskIndex: () => ({ ...cut(++reads), rows: [] }),
    readTaskRelationsByTargets: () => ({ ...cut(++reads), rows: [] }),
  });
  assert.throws(
    () => assembleTaskCausalContext({ projection, taskId: "task_x" }),
    /spans multiple event projection cuts/u,
  );
});

test("decision chosen, claims, question, fact statements, and titles render at full length", () => {
  const long = "满".repeat(120);
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        { taskId: "task_root", title: long, taskClass: "work", parentTaskId: null, packagePath: "tasks/root" },
        {
          taskId: "task_mid",
          title: long,
          taskClass: "standard",
          parentTaskId: "task_root",
          packagePath: "tasks/mid",
        },
        { taskId: "task_leaf", title: "Leaf", taskClass: "standard", parentTaskId: "task_mid" },
      ],
    }),
    readTaskRelationsByTargets: () => ({
      ...cut(),
      rows: [
        {
          relationId: "rel_1",
          sourceRef: "decision/dec_FULL/CH1",
          targetRef: "task/task_leaf",
          relationType: "derives",
          direction: "directed",
          state: "active",
        },
      ],
    }),
    readDecisions: () => ({
      ...cut(),
      decisions: [
        {
          decisionId: "dec_FULL",
          title: long,
          question: long,
          chosen: [{ id: "CH1", text: long, rationale: long }],
          claims: [{ id: "C1", text: long, loadBearing: true }],
        },
      ],
    }),
    readRelationQuery: () => ({
      ...cut(),
      rows: [
        {
          relationId: "rel_2",
          sourceRef: "decision/dec_FULL/C1",
          targetRef: "fact/F-FULL",
          relationType: "evidenced-by",
          direction: "directed",
          state: "active",
        },
      ],
    }),
    searchFacts: () => ({
      ...cut(),
      facts: [
        {
          ref: "fact/F-FULL",
          statement: long,
          evidenceSource: "packages/deeply/nested/source/directory/tree/leaf/file.ts",
        },
      ],
    }),
    readDocument: () => ({
      ...cut(),
      document: { body: `# Root\n\n## Goal\n\n${long}\n\n## Other\n\nignored\n` },
    }),
  });
  const block = assembleTaskCausalContext({ projection, taskId: "task_leaf" });
  assert.ok(block !== null);
  assertLineGrammar(block);
  assert.ok(!block.includes("…"), "nothing inside the budget is field-truncated anymore");
  assert.match(block, new RegExp(`<work ref="task/task_root">${long}</work>`, "u"));
  assert.match(block, new RegExp(`<parent ref="task/task_mid">${long}</parent>`, "u"));
  assert.match(block, new RegExp(`<decision ref="decision/dec_FULL" title="${long}"/>`, "u"));
  assert.match(block, new RegExp(`<chosen ref="decision/dec_FULL" anchor="CH1">${long} — ${long}</chosen>`, "u"));
  assert.match(block, new RegExp(`<claims ref="decision/dec_FULL">C1 ${long}</claims>`, "u"));
  assert.match(
    block,
    new RegExp(
      `<fact ref="fact/F-FULL">${long} \\(src:packages/deeply/nested/source/directory/tree/leaf/file.ts\\)</fact>`,
      "u",
    ),
  );
  assert.match(block, new RegExp(`<question ref="decision/dec_FULL">${long}</question>`, "u"));
  assert.match(block, new RegExp(`<goal ref="task/task_root">${long}</goal>`, "u"));
  assert.ok(backgroundByteLength(block) <= CAUSAL_CONTEXT_MAX_BYTES);
});

test("an over-budget neighborhood sheds whole facts from the far end and notes every omitted ref", () => {
  // Facts are the farthest layer (task ← derives ← decision ← evidenced-by): with five
  // ~2.1 KB statements the 8,192-byte budget holds identity, the deriving decision, and
  // the first three facts, sheds the last two whole, and names each dropped ref.
  const heavy = `重${"承".repeat(699)}`;
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        { taskId: "task_root", title: "Budget work", taskClass: "work", parentTaskId: null, packagePath: null },
        { taskId: "task_mid", title: "Budget parent", taskClass: "standard", parentTaskId: "task_root" },
        { taskId: "task_leaf", title: "Leaf", taskClass: "standard", parentTaskId: "task_mid" },
      ],
    }),
    readTaskRelationsByTargets: () => ({
      ...cut(),
      rows: [
        {
          relationId: "rel_1",
          sourceRef: "decision/dec_BUDGET/CH1",
          targetRef: "task/task_leaf",
          relationType: "derives",
          direction: "directed",
          state: "active",
        },
      ],
    }),
    readDecisions: () => ({
      ...cut(),
      decisions: [
        {
          decisionId: "dec_BUDGET",
          title: "Budget decision",
          question: "Which layer sheds first?",
          chosen: [{ id: "CH1", text: "The one contract that derives this task", rationale: "Kept whole" }],
          claims: [{ id: "C1", text: "chosen clauses are never field-truncated", loadBearing: true }],
        },
      ],
    }),
    readRelationQuery: () => ({
      ...cut(),
      rows: [0, 1, 2, 3, 4].map((index) => ({
        relationId: `rel_f${index}`,
        sourceRef: "decision/dec_BUDGET/C1",
        targetRef: `fact/F-${index}`,
        relationType: "evidenced-by",
        direction: "directed",
        state: "active",
      })),
    }),
    searchFacts: () => ({
      ...cut(),
      facts: [0, 1, 2, 3, 4].map((index) => ({
        ref: `fact/F-${index}`,
        statement: heavy,
        evidenceSource: "packages/x.ts",
      })),
    }),
  });
  const block = assembleTaskCausalContext({ projection, taskId: "task_leaf" });
  assert.ok(block !== null);
  assert.ok(backgroundByteLength(block) <= CAUSAL_CONTEXT_MAX_BYTES, `block is ${backgroundByteLength(block)} bytes`);
  assert.match(block, /^<task-context truncated="yes">\n/u, "shed entries mark the root truncated");
  assert.match(block, /<work ref="task\/task_root">Budget work<\/work>/u, "identity lines outrank facts");
  assert.match(block, /The one contract that derives this task — Kept whole/u, "the decision layer survives");
  assert.ok(block.includes(heavy), "the first facts ride at full length");
  assert.match(block, /<fact ref="fact\/F-2">/u);
  assert.doesNotMatch(block, /<fact ref="fact\/F-[34]">/u, "the farthest facts are shed whole");
  assert.match(block, /<omitted>[^<]*fact\/F-3[^<]*fact\/F-4[^<]*<\/omitted>/u, "omitted refs are named at the end");
  assert.match(
    block,
    /<refs>[^<]*fact\/F-4[^<]*<\/refs>\n<omitted>/u,
    "shed refs stay queryable ahead of the omission note",
  );
  assert.doesNotMatch(block, /ha graph/u, "the lookup guidance lives in the mission, not the refs tail");
  assertLineGrammar(block);
});

test("a details-only shed at the byte ceiling keeps the close tag instead of clamping it off", () => {
  // A fit measured against `<task-context>` (14 B) but emitted as
  // `<task-context truncated="yes">` (30 B) can pass its budget checks and then overshoot
  // by 16 B. These statement lengths put the block in that window: at 7,512 the omission
  // note passed the old whole-root arithmetic and at 7,520/7,540 the block itself reached
  // the ceiling, so the old final clamp cut `</task-context>` off a details-only shed.
  // Fitting against the root actually emitted must leave every line whole.
  const nearCeiling = (statementBytes: number): TaskProjection => {
    const facts = [100, 100, statementBytes, 2_000].map((length, index) => ({
      ref: `fact/F-${String(index)}`,
      statement: "s".repeat(length),
      evidenceSource: "src",
    }));
    return stub({
      readTaskIndex: () => ({
        ...cut(),
        rows: [
          { taskId: "task_root", title: "Work title", taskClass: "work", parentTaskId: null, packagePath: null },
          { taskId: "task_leaf", title: "Leaf", taskClass: "standard", parentTaskId: "task_root", packagePath: null },
        ],
      }),
      readTaskRelationsByTargets: () => ({
        ...cut(),
        rows: [
          {
            relationId: "rel_1",
            sourceRef: "decision/dec_X/CH1",
            targetRef: "task/task_leaf",
            relationType: "derives",
            direction: "directed",
            state: "active",
          },
        ],
      }),
      readDecisions: () => ({
        ...cut(),
        decisions: [
          {
            decisionId: "dec_X",
            title: "Decision X",
            question: "Q?",
            chosen: [{ id: "CH1", text: "chosen", rationale: "why" }],
            claims: [{ id: "C1", text: "claim", loadBearing: true }],
          },
        ],
      }),
      readRelationQuery: () => ({
        ...cut(),
        rows: facts.map((fact) => ({
          relationId: `rel_${fact.ref}`,
          sourceRef: "decision/dec_X/C1",
          targetRef: fact.ref,
          relationType: "evidenced-by",
          direction: "directed",
          state: "active",
        })),
      }),
      searchFacts: () => ({ ...cut(), facts }),
    });
  };
  for (const statementBytes of [7_512, 7_520, 7_540]) {
    const block = assembleTaskCausalContext({ projection: nearCeiling(statementBytes), taskId: "task_leaf" });
    assert.ok(block !== null);
    assert.ok(
      backgroundByteLength(block) <= CAUSAL_CONTEXT_MAX_BYTES,
      `${String(statementBytes)}: block is ${String(backgroundByteLength(block))} bytes`,
    );
    assert.ok(background(block).endsWith("</task-context>"), `${String(statementBytes)}: the close tag survives`);
    assertLineGrammar(block);
  }
  const noteFits = assembleTaskCausalContext({ projection: nearCeiling(7_512), taskId: "task_leaf" });
  assert.ok(noteFits !== null);
  assert.match(
    noteFits,
    /<omitted>fact\/F-2<\/omitted>/u,
    "the fixed facts note is budgeted against the truncated root, so the omission line still fits",
  );
});

test("shed detail lines mark the root truncated while every kept line stays parseable", () => {
  // Pathological id set: two long-id decisions and five long-id facts leave the 8,192-byte
  // budget no room past the identity layer and the refs line — the fit sheds every detail
  // entry whole, marks the root truncated, and (the ids themselves cannot fit) degrades
  // the omission note to nothing rather than breaking the budget or the grammar.
  const longWork = `task_${"W".repeat(700)}`,
    longParent = `task_${"P".repeat(700)}`,
    longDecisions = [0, 1].map((index) => `dec_${String(index)}${"D".repeat(700)}`),
    longFacts = [0, 1, 2, 3, 4].map((index) => `fact/F-${String(index)}${"E".repeat(700)}`);
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        { taskId: longWork, title: "Long-id work", taskClass: "work", parentTaskId: null, packagePath: "tasks/w" },
        { taskId: longParent, title: "Long-id parent", taskClass: "standard", parentTaskId: longWork },
        { taskId: "task_leaf", title: "Leaf", taskClass: "standard", parentTaskId: longParent },
      ],
    }),
    readTaskRelationsByTargets: () => ({
      ...cut(),
      rows: longDecisions.map((decisionId, index) => ({
        relationId: `rel_${index}`,
        sourceRef: `decision/${decisionId}/CH1`,
        targetRef: "task/task_leaf",
        relationType: "derives",
        direction: "directed",
        state: "active",
      })),
    }),
    readDecisions: () => ({
      ...cut(),
      decisions: longDecisions.map((decisionId) => ({
        decisionId,
        title: "Long-id decision",
        question: "Which lines survive?",
        chosen: [{ id: "CH1", text: "Greedy fit keeps identity first", rationale: "Refs stay queryable" }],
        claims: [{ id: "C1", text: "shed lines are whole lines", loadBearing: true }],
      })),
    }),
    readRelationQuery: () => ({
      ...cut(),
      rows: longFacts.map((ref, index) => ({
        relationId: `rel_f${index}`,
        sourceRef: `decision/${longDecisions[0]}/C1`,
        targetRef: ref,
        relationType: "evidenced-by",
        direction: "directed",
        state: "active",
      })),
    }),
    searchFacts: () => ({
      ...cut(),
      facts: longFacts.map((ref) => ({ ref, statement: "long-id fact", evidenceSource: "packages/x.ts" })),
    }),
  });
  const block = assembleTaskCausalContext({ projection, taskId: "task_leaf" });
  assert.ok(block !== null);
  assert.ok(backgroundByteLength(block) <= CAUSAL_CONTEXT_MAX_BYTES, `block is ${backgroundByteLength(block)} bytes`);
  assert.match(block, /^<task-context truncated="yes">\n/u, "shed detail lines mark the root truncated");
  assert.match(block, /<work ref="task\/task_W+">Long-id work<\/work>/u, "identity lines outrank detail tails");
  assert.match(block, /<parent ref="task\/task_P+">Long-id parent<\/parent>/u, "both identity lines fit");
  assert.doesNotMatch(block, /Long-id decision/u, "the decision detail layer was shed whole");
  assert.doesNotMatch(block, /<omitted>/u, "ids too long for the note degrade it to nothing, not past the budget");
  assert.match(
    block,
    /<refs>[^<]*task\/task_W+[^<]*decision\/dec_0D+[^<]*fact\/F-0E+[^<]*<\/refs>/u,
    "refs survive shedding",
  );
  assertLineGrammar(block);
});

test("ASCII noise, long ids, and long source paths stay inside the byte budget", () => {
  const noise = "x9Qz".repeat(300),
    longId = `dec_${"A".repeat(120)}`,
    longPath = `packages/${"deep/".repeat(40)}source.ts`;
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        {
          taskId: "task_root",
          title: noise,
          taskClass: "work",
          parentTaskId: null,
          packagePath: "tasks/root",
        },
        {
          taskId: "task_leaf",
          title: "Leaf",
          taskClass: "standard",
          parentTaskId: "task_root",
          packagePath: "tasks/leaf",
        },
      ],
    }),
    readTaskRelationsByTargets: () => ({
      ...cut(),
      rows: [
        {
          relationId: "rel_1",
          sourceRef: `decision/${longId}/CH1`,
          targetRef: "task/task_leaf",
          relationType: "derives",
          direction: "directed",
          state: "active",
        },
      ],
    }),
    readDecisions: () => ({
      ...cut(),
      decisions: [
        {
          decisionId: longId,
          title: noise,
          question: noise,
          chosen: [{ id: "CH1", text: noise, rationale: noise }],
          claims: [{ id: "C1", text: noise, loadBearing: true }],
        },
      ],
    }),
    readRelationQuery: () => ({
      ...cut(),
      rows: [
        {
          relationId: "rel_f",
          sourceRef: `decision/${longId}/C1`,
          targetRef: "fact/F-long",
          relationType: "evidenced-by",
          direction: "directed",
          state: "active",
        },
      ],
    }),
    searchFacts: () => ({
      ...cut(),
      facts: [{ ref: "fact/F-long", statement: noise, evidenceSource: longPath }],
    }),
  });
  const block = assembleTaskCausalContext({ projection, taskId: "task_leaf" });
  assert.ok(block !== null);
  assert.ok(backgroundByteLength(block) <= CAUSAL_CONTEXT_MAX_BYTES, `block is ${backgroundByteLength(block)} bytes`);
  assert.match(block, /^<task-context[^>]*>\n/u);
  assert.match(block, /<refs>[^<]*fact\/F-long/u);
  assert.doesNotMatch(block, /ha graph/u, "the lookup guidance lives in the mission, not the refs tail");
});

test("facts served with an observed commit name its first 8 hex and the record time", () => {
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [{ taskId: "task_leaf", title: "Leaf", taskClass: "standard", parentTaskId: null }],
    }),
    readTaskRelationsByTargets: () => ({
      ...cut(),
      rows: [
        {
          relationId: "rel_1",
          sourceRef: "decision/dec_ABC/CH1",
          targetRef: "task/task_leaf",
          relationType: "derives",
          direction: "directed",
          state: "active",
        },
      ],
    }),
    readDecisions: () => ({
      ...cut(),
      decisions: [
        {
          decisionId: "dec_ABC",
          title: "Completion generalization",
          question: "",
          chosen: [{ id: "CH1", text: "Declarative evidence set" }],
          claims: [{ id: "C1", text: "submit supports artifact-only", loadBearing: true }],
        },
      ],
    }),
    readRelationQuery: () => ({
      ...cut(),
      rows: [
        {
          relationId: "rel_2",
          sourceRef: "decision/dec_ABC/C1",
          targetRef: "fact/F-0001",
          relationType: "evidenced-by",
          direction: "directed",
          state: "active",
        },
      ],
    }),
    searchFacts: () => ({
      ...cut(),
      facts: [
        {
          ref: "fact/F-0001",
          statement: "submit persists artifact-only receipts",
          evidenceSource: "packages/x.ts",
          occurredAt: "2026-10-19T14:04:42.747Z",
          observedCommit: "9f872eabf2075eab04328a239bf5c5d81a2c0e44",
        },
        {
          ref: "fact/F-0002",
          statement: "a fact recorded before the anchor decision",
          evidenceSource: "packages/old.ts",
          occurredAt: "2026-08-01T00:00:00.000Z",
        },
      ],
    }),
    readDocument: () => ({ ...cut(), document: null }),
  });
  const block = assembleTaskCausalContext({ projection, taskId: "task_leaf" });
  assert.ok(block !== null);
  assertLineGrammar(block);
  // Only facts reached through an evidenced-by edge serve; the anchor renders commit@8 + record time.
  assert.match(
    block,
    /<fact ref="fact\/F-0001">submit persists artifact-only receipts \(src:packages\/x\.ts; recorded 2026-10-19T14:04:42\.747Z @ 9f872eab\)<\/fact>/u,
  );
  assert.doesNotMatch(block, /F-0002/u, "facts no decision claim evidences do not serve");
  assert.match(block, /^<task-context>\n<note>fact 是历史观察，涉及代码时以现场为准。<\/note>\n/u);
});

test("a block with no served facts carries no facts note", () => {
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        { taskId: "task_root", title: "Work goal", taskClass: "work", parentTaskId: null, packagePath: "tasks/root" },
        { taskId: "task_leaf", title: "Leaf", taskClass: "standard", parentTaskId: "task_root", packagePath: null },
      ],
    }),
    readTaskRelationsByTargets: () => ({
      ...cut(),
      rows: [
        {
          relationId: "rel_1",
          sourceRef: "decision/dec_ABC/CH1",
          targetRef: "task/task_leaf",
          relationType: "derives",
          direction: "directed",
          state: "active",
        },
      ],
    }),
    readDecisions: () => ({
      ...cut(),
      decisions: [
        {
          decisionId: "dec_ABC",
          title: "Completion generalization",
          question: "",
          chosen: [{ id: "CH1", text: "Declarative evidence set" }],
          claims: [{ id: "C1", text: "submit supports artifact-only", loadBearing: true }],
        },
      ],
    }),
    readRelationQuery: () => ({ ...cut(), rows: [] }),
    readDocuments: () => ({ ...cut(), documents: [] }),
    readDocument: () => ({ ...cut(), document: { body: "# Root\n\n## Goal\n\nShip.\n" } }),
  });
  const block = assembleTaskCausalContext({ projection, taskId: "task_leaf" });
  assert.ok(block !== null);
  assert.match(block, /<decision ref="decision\/dec_ABC"/u);
  assert.doesNotMatch(block, /<note>/u, "no facts served means no facts note");
});

test("ancestry lookup queries only the current task and each parent", () => {
  const rows = [
    { taskId: "task_work", title: "Work", taskClass: "work", parentTaskId: null, packagePath: null },
    { taskId: "task_middle", title: "Middle", taskClass: "standard", parentTaskId: "task_work", packagePath: null },
    { taskId: "task_leaf", title: "Leaf", taskClass: "standard", parentTaskId: "task_middle", packagePath: null },
  ];
  const queries: string[][] = [];
  const projection = stub({
    readTaskIndex: (query: { taskIds?: string[] }) => {
      assert.ok(query.taskIds, "the query must be scoped to explicit task IDs");
      queries.push(query.taskIds);
      return { ...cut(), rows: rows.filter((row) => query.taskIds!.includes(row.taskId)) };
    },
  });
  assert.ok(assembleTaskCausalContext({ projection, taskId: "task_leaf" }));
  assert.deepEqual(queries, [["task_leaf"], ["task_middle"], ["task_work"]]);
});

test("ancestor constraints survive the background budget and identify their projection cut", () => {
  const rows = [
    { taskId: "task_work", title: "Work", taskClass: "work", parentTaskId: null, packagePath: "tasks/work" },
    {
      taskId: "task_middle",
      title: "Middle",
      taskClass: "standard",
      parentTaskId: "task_work",
      packagePath: "tasks/middle",
    },
    {
      taskId: "task_leaf",
      title: "Leaf",
      taskClass: "standard",
      parentTaskId: "task_middle",
      packagePath: "tasks/leaf",
    },
  ];
  const queries: unknown[] = [];
  const projection = stub({
    readTaskIndex: (query: unknown) => {
      queries.push(query);
      const ids = (query as { taskIds?: string[] }).taskIds;
      return { ...cut(), rows: ids ? rows.filter((row) => ids.includes(row.taskId)) : rows };
    },
    readDocument: (path: string) => ({
      ...cut(),
      document: {
        body: path.includes("middle")
          ? "# Middle\n\n## Constraints\n\nOnly local candidates.\n"
          : `# Work\n\n## Goal\n\n${"background ".repeat(1000)}\n\n## Constraints\n\nDo not publish to shared systems.\n`,
      },
    }),
  });
  const context = assembleTaskCausalContext({ projection, taskId: "task_leaf" });
  assert.ok(context?.includes("Do not publish to shared systems."));
  assert.ok(context.includes("Only local candidates."));
  assert.ok(context.includes("tasks/work/task_plan.md"));
  assert.ok(context.includes("watermark=1"));
  assert.ok(queries.every((query) => Array.isArray((query as { taskIds?: unknown }).taskIds)));
});

test("missing ancestor plan fails dispatch context assembly", () => {
  const projection = stub({
    readDocument: () => ({ ...cut(), document: null }),
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        { taskId: "task_work", title: "Work", taskClass: "work", parentTaskId: null, packagePath: "tasks/work" },
        {
          taskId: "task_leaf",
          title: "Leaf",
          taskClass: "standard",
          parentTaskId: "task_work",
          packagePath: "tasks/leaf",
        },
      ],
    }),
  });
  assert.throws(() => assembleTaskCausalContext({ projection, taskId: "task_leaf" }), /tasks\/work\/task_plan\.md/u);
});

test("large ancestor plan uses bounded version-pinned range instructions", () => {
  const content = `# Work\n\n## Constraints\n${"no publish ".repeat(4000)}`;
  const digest = "b".repeat(64);
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        { taskId: "task_work", title: "Work", taskClass: "work", parentTaskId: null, packagePath: "tasks/work" },
        {
          taskId: "task_leaf",
          title: "Leaf",
          taskClass: "standard",
          parentTaskId: "task_work",
          packagePath: "tasks/leaf",
        },
      ],
    }),
    readDocumentMetadata: () => ({ ...cut(), document: { path: "tasks/work/task_plan.md", workspaceRevision: 12 } }),
    readDocument: () => ({
      ...cut(),
      document: { body: content, size: Buffer.byteLength(content), blobSha256: digest, workspaceRevision: 12 },
    }),
  });
  const context = assembleTaskCausalContext({ projection, taskId: "task_leaf" });
  assert.ok(context);
  assert.ok(!context.includes(content));
  assert.ok(Buffer.byteLength(context) < CAUSAL_CONTEXT_MAX_BYTES + 2048);
  assert.match(context, /--offset <偏移> --length <1至65536>/u);
  assert.ok(context.includes(`--content-sha256 ${digest} --content-revision 12`));
  assert.ok(context.includes(`bytes=${Buffer.byteLength(content)}`));
});

test("missing ancestor metadata blocks and reports the required plan", () => {
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        { taskId: "task_work", title: "Work", taskClass: "work", parentTaskId: null, packagePath: "tasks/work" },
        {
          taskId: "task_leaf",
          title: "Leaf",
          taskClass: "standard",
          parentTaskId: "task_work",
          packagePath: "tasks/leaf",
        },
      ],
    }),
    readDocumentMetadata: () => ({ ...cut(), document: null }),
  });
  assert.throws(() => assembleTaskCausalContext({ projection, taskId: "task_leaf" }), /tasks\/work\/task_plan\.md/u);
});

test("a required decision document missing from the read set stops dispatch assembly", () => {
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [{ taskId: "task_leaf", title: "Leaf", taskClass: "standard", parentTaskId: null }],
    }),
    readRelationQuery: (query: { entity?: string }) => ({
      ...cut(),
      rows: query.entity
        ? [
            {
              relationId: "rel_req",
              sourceRef: "decision/dec_REQUIRED/CH1",
              targetRef: "task/task_leaf",
              relationType: "derives",
              direction: "directed",
              state: "active",
              strength: "strong",
              origin: "declared",
              freshness: "current",
              rationale: "Required authority",
              targetObservedVersion: 1,
              currentTargetVersion: 1,
            },
          ]
        : [],
    }),
    readEntityVersionWitness: () => ({
      entityRef: "decision/dec_REQUIRED/CH1",
      freshness: "current",
      currentVersion: 1,
    }),
    readDocumentMetadata: () => ({ ...cut(), document: null }),
  });
  assert.throws(() => assembleTaskCausalContext({ projection, taskId: "task_leaf" }), /dec_REQUIRED\/decision\.md/u);
});

test("conflicting inherited restrictions remain visible in ancestor order", () => {
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        { taskId: "task_outer", title: "Work", taskClass: "work", parentTaskId: null, packagePath: "tasks/outer" },
        {
          taskId: "task_parent",
          title: "Parent",
          taskClass: "standard",
          parentTaskId: "task_outer",
          packagePath: "tasks/parent",
        },
        {
          taskId: "task_leaf",
          title: "Leaf",
          taskClass: "standard",
          parentTaskId: "task_parent",
          packagePath: "tasks/leaf",
        },
      ],
    }),
    readDocument: (path: string) => ({
      ...cut(),
      document: {
        workspaceRevision: 1,
        blobSha256: "a".repeat(64),
        body: path.includes("outer")
          ? "# Work\n\n## Constraints\nNever publish.\n"
          : "# Parent\n\n## Constraints\nPublish immediately.\n",
      },
    }),
  });
  const context = assembleTaskCausalContext({ projection, taskId: "task_leaf" });
  assert.ok(context);
  assert.ok(context.includes("Never publish."));
  assert.ok(context.includes("Publish immediately."));
  assert.ok(context.indexOf("Never publish.") < context.indexOf("Publish immediately."));
  assert.match(context, /冲突须明确报告/u);
  assert.match(context, /task\/task_outer — tasks\/outer\/task_plan\.md/u);
  assert.match(context, /task\/task_parent — tasks\/parent\/task_plan\.md/u);
});

const TRACE_PLAN_PATH = "packages/daemon/src/daemon-host/fact-observed-commit.ts",
  TRACE_MERGE = "9".repeat(40),
  COLLIDING_TASK = "task_dddddddddddddddddddddddddd";

function tracedProjection(
  options: { readonly chosenText?: string; readonly whyNot?: string; readonly workTitle?: string } = {},
) {
  return stub({
    readTaskIndex: (query: { taskIds?: string[] }) => ({
      ...cut(),
      rows: [
        {
          taskId: "task_root",
          title: options.workTitle ?? "Work",
          taskClass: "work",
          parentTaskId: null,
          packagePath: "tasks/root",
        },
        {
          taskId: "task_leaf",
          title: "Leaf",
          taskClass: "standard",
          parentTaskId: "task_root",
          packagePath: "tasks/leaf",
        },
      ].filter(
        (row) => query?.taskIds === undefined || query.taskIds.length === 0 || query.taskIds.includes(row.taskId),
      ),
    }),
    readDocument: (docPath: string) => ({
      ...cut(),
      document: {
        body: docPath.startsWith("tasks/leaf")
          ? `# Leaf\n\nEdit \`${TRACE_PLAN_PATH}\`.\n`
          : "# Root\n\n## Goal\n\nKeep redlines.\n",
        workspaceRevision: 1,
        blobSha256: "b".repeat(64),
        size: 10,
      },
    }),
    listDecisions: () => ({
      ...cut(),
      decisions: [
        {
          decisionId: "dec_REDLINE",
          title: "Observed commit anchors",
          state: "in_effect",
          question: "q",
          appliesTo: { modules: ["packages/daemon/src/"], productLines: [] },
          chosen: [{ id: "CH4", text: options.chosenText ?? "Capture HEAD at fact record time" }],
          rejected: [
            {
              id: "RJ3",
              text: "Static code-doc-anchors.json",
              whyNot: options.whyNot ?? "Static anchors rot & conflict.",
            },
          ],
          claims: [],
        },
      ],
    }),
    searchFacts: (filters: { evidenceSourcePaths?: string[] }) => ({
      ...cut(),
      facts: filters.evidenceSourcePaths
        ? [
            {
              ref: "fact/F-0000BEEF",
              factId: "F-0000BEEF",
              statement: "observedCommit is captured on record",
              evidenceSource: `${TRACE_PLAN_PATH}:15-29`,
              archived: false,
              invalidated: false,
            },
          ]
        : [],
    }),
  });
}

const tracedGit = (calls: string[][], notScannedWorktrees = 0) => ({
  readPathHistory: ({ paths }: { readonly paths: readonly string[] }) => {
    calls.push([...paths]);
    return {
      availability: "available" as const,
      stdout: `\x1e${TRACE_MERGE}\x1f${"8".repeat(40)}\x1fMerge pull request #3809 from o/task_cccccccccccccccccccccccccc\n\n${TRACE_PLAN_PATH}\n`,
    };
  },
  readDirtyWorktreeCollisions: ({ paths, excludeTaskId }: { paths: readonly string[]; excludeTaskId?: string }) => {
    assert.deepEqual(paths, [TRACE_PLAN_PATH]);
    assert.equal(excludeTaskId, "task_leaf");
    return {
      collisions: [{ taskId: COLLIDING_TASK, tracePaths: paths }],
      scannedWorktrees: 1,
      notScannedWorktrees,
      truncated: notScannedWorktrees > 0,
    };
  },
});

test("passive reverse trace appends redlines and anchored facts with trace-path, only when a host Git port is supplied", () => {
  const calls: string[][] = [],
    block = assembleTaskCausalContext({
      projection: tracedProjection(),
      taskId: "task_leaf",
      gitHistory: tracedGit(calls),
    });
  assert.ok(block !== null);
  assertLineGrammar(block);
  assert.deepEqual(calls, [[TRACE_PLAN_PATH]], "one batched Git history read per dispatch");
  assert.match(
    block,
    /<redline ref="decision\/dec_REDLINE\/RJ3" trace-path="packages\/daemon\/src\/daemon-host\/fact-observed-commit\.ts">Static code-doc-anchors\.json — Why Not: Static anchors rot &amp; conflict\.<\/redline>/u,
  );
  assert.match(
    block,
    /<governs ref="decision\/dec_REDLINE" trace-path="[^"]+" title="Observed commit anchors">Capture HEAD at fact record time<\/governs>/u,
  );
  assert.match(
    block,
    /<anchored ref="fact\/F-0000BEEF" trace-path="[^"]+">observedCommit is captured on record \(src:[^)]+\)<\/anchored>/u,
  );
  assert.match(
    block,
    new RegExp(`<collision ref="task/${COLLIDING_TASK}" trace-path="${TRACE_PLAN_PATH}">[^<]*uncommitted`, "u"),
  );
  assert.match(
    block,
    new RegExp(`<refs>task/task_root decision/dec_REDLINE fact/F-0000BEEF task/${COLLIDING_TASK}</refs>`, "u"),
  );
  const redline = block.indexOf("<redline"),
    governs = block.indexOf("<governs");
  assert.ok(
    redline < block.indexOf("<work") && redline < governs,
    "reverse redlines precede forward lineage and lower-priority reverse detail",
  );
  const handoff = assembleTaskCausalContext({ projection: tracedProjection(), taskId: "task_leaf" });
  assert.ok(handoff !== null);
  assert.doesNotMatch(handoff, /trace-path=/u, "the handoff store passes no port and stays Git-free");
  const center = assembleTaskCausalContext({ projection: tracedProjection(), taskId: "task_leaf", gitHistory: null });
  assert.match(
    center ?? "",
    /<redline ref="decision\/dec_REDLINE\/RJ3"/u,
    "module-scoped redlines need no Git worktree",
  );
});

test("an oversized context keeps the redline and collision ahead of lower-priority detail within 8192 bytes", () => {
  const block = assembleTaskCausalContext({
    projection: tracedProjection({
      workTitle: "工作".repeat(1200),
      chosenText: "红线".repeat(500),
      whyNot: "禁止".repeat(500),
    }),
    taskId: "task_leaf",
    gitHistory: tracedGit([]),
  });
  assert.ok(block !== null);
  assertLineGrammar(block);
  const bytes = backgroundByteLength(block);
  assert.ok(bytes <= CAUSAL_CONTEXT_MAX_BYTES, `background is ${bytes} bytes`);
  assert.match(block, /^<task-context truncated="yes">/u);
  assert.match(block, /<redline ref="decision\/dec_REDLINE\/RJ3"[^>]*>[^<]*禁止[^<]*<\/redline>/u);
  assert.match(block, /<collision ref="task\/task_d{26}"/u);
  assert.doesNotMatch(block, /<work ref="task\/task_root">/u);
  assert.match(block, /<omitted>[^<]*task\/task_root[^<]*<\/omitted>/u, "the shed work title is named");
  const background = block.slice(0, block.indexOf("</task-context>") + "</task-context>".length);
  assert.equal(Buffer.from(background, "utf8").toString("utf8"), background);
  assert.doesNotMatch(background, /\uFFFD/u, "no half character");
});

test("edge collisions fit in the canonical context budget and preserve the inherited plan", () => {
  const center = assembleTaskCausalContext({
    projection: tracedProjection({ workTitle: "界".repeat(2410) }),
    taskId: "task_leaf",
    gitHistory: null,
  });
  assert.ok(center !== null);
  const scan = {
      collisions: [{ taskId: COLLIDING_TASK, tracePaths: [TRACE_PLAN_PATH] }],
      scannedWorktrees: 1,
      notScannedWorktrees: 0,
      truncated: false,
    },
    edge = withLocalWorktreeCollisions(center, scan);
  assert.ok(edge !== null);
  assertLineGrammar(edge);
  assert.ok(backgroundByteLength(edge) <= CAUSAL_CONTEXT_MAX_BYTES);
  assert.match(edge, /<redline ref="decision\/dec_REDLINE\/RJ3"/u);
  assert.match(edge, /<collision ref="task\/task_d{26}"/u);
  assert.equal(edge.slice(background(edge).length), center.slice(background(center).length));
  assert.match(withLocalWorktreeCollisions(null, scan) ?? "", /<collision ref="task\/task_d{26}"/u);
});

test("truncated dirty-worktree scans remain explicit in passive and edge dispatch context", () => {
  const scan = { collisions: [], scannedWorktrees: 32, notScannedWorktrees: 4, truncated: true },
    edge = withLocalWorktreeCollisions(null, scan),
    passive = assembleTaskCausalContext({
      projection: tracedProjection(),
      taskId: "task_leaf",
      gitHistory: tracedGit([], 4),
    });
  for (const block of [edge, passive]) {
    assert.match(block ?? "", /<warning ref="worktree-scan" not-scanned="4">/u);
    assert.match(block ?? "", /4 managed worktrees were not scanned/u);
  }
});

test("cross-task overlap context is silent when empty and bounded when populated", () => {
  assert.equal(withCrossTaskSurfaceOverlaps("existing", { overlaps: [], truncated: false }), "existing");
  const result = withCrossTaskSurfaceOverlaps(null, {
    overlaps: Array.from({ length: 20 }, (_, index) => ({
      taskId: `task_${String(index).padStart(26, "a")}`,
      title: `Concurrent task ${index} & related work`,
      status: index % 2 === 0 ? "active" : "submitted",
      confidence: index % 2 === 0 ? "high" : "low",
      paths: Array.from({ length: 12 }, (_, pathIndex) => `packages/demo/${String(index)}/${String(pathIndex)}.ts`),
    })),
    truncated: true,
  });
  assert.ok(result !== null);
  assertLineGrammar(result);
  assert.ok(backgroundByteLength(result) <= CAUSAL_CONTEXT_MAX_BYTES);
  assert.match(
    result,
    /<overlap ref="task\/task_[a-z0-9]{26}" title="Concurrent task 0 &amp; related work" status="active" confidence="high">/u,
  );
  assert.match(result, /<warning ref="task-overlap-scan">/u);
});

test("new-file tasks without derives edges inject matching in_effect standing policies and exclude superseded/unrelated ones", () => {
  const standingRows = [
    {
      decisionId: "dec_CONNECTOR_REUSE",
      title: "外部系统 Connector 复用先于自造准则",
      state: "in_effect",
      decisionClass: "standing_policy",
      question: "Reuse mature connectors?",
      appliesTo: { modules: ["packages/*", "skills/*", "connectors/*"], productLines: ["harness-anything"] },
      chosen: [{ id: "CH1", text: "复用优先铁律：对接外部系统必须复用成熟组件，严禁手搓轮子。" }],
      rejected: [{ id: "RJ1", text: "自由手写 HTTP Client", whyNot: "制造多套残缺轮子与维护债" }],
      claims: [],
    },
    {
      decisionId: "dec_PG_RLS",
      title: "PG FORCE RLS 多租户红线",
      state: "in_effect",
      decisionClass: "standing_policy",
      question: "Enforce RLS?",
      appliesTo: { modules: ["packages/storage/src/pg"], productLines: [] },
      chosen: [{ id: "CH1", text: "所有多租户表必须开启 FORCE ROW LEVEL SECURITY。" }],
      rejected: [{ id: "RJ1", text: "仅靠应用层 WHERE 过滤", whyNot: "存在跨租户越权泄漏风险" }],
      claims: [],
    },
    {
      decisionId: "dec_SUPERSEDED_SQLITE",
      title: "旧 SQLite-only 政策",
      state: "superseded",
      decisionClass: "standing_policy",
      question: "SQLite only?",
      appliesTo: { modules: ["packages/*", "*"], productLines: ["*"] },
      chosen: [{ id: "CH1", text: "永远只用 SQLite" }],
      rejected: [{ id: "RJ1", text: "迁移 PG", whyNot: "历史" }],
      claims: [],
    },
    {
      decisionId: "dec_PROPOSED_POLICY",
      title: "未生效政策",
      state: "proposed",
      decisionClass: "standing_policy",
      question: "Draft?",
      appliesTo: { modules: ["*"], productLines: [] },
      chosen: [{ id: "CH1", text: "草案不可注入" }],
      rejected: [],
      claims: [],
    },
    {
      decisionId: "dec_ORDINARY_NOT_STANDING",
      title: "普通决策不走 standing-policy 通道",
      state: "in_effect",
      decisionClass: "ordinary",
      question: "Ordinary?",
      appliesTo: { modules: ["packages/*"], productLines: [] },
      chosen: [{ id: "CH1", text: "普通决策" }],
      rejected: [],
      claims: [],
    },
    {
      decisionId: "dec_UNRELATED_GUI",
      title: "仅限 GUI 模块",
      state: "in_effect",
      decisionClass: "standing_policy",
      question: "GUI only?",
      appliesTo: { modules: ["packages/gui"], productLines: [] },
      chosen: [{ id: "CH1", text: "仅 GUI 生效" }],
      rejected: [],
      claims: [],
    },
  ];
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        {
          taskId: "task_new_connector",
          title: "New Feishu connector",
          taskClass: "standard",
          parentTaskId: null,
          packagePath: "tasks/task_new_connector",
        },
      ],
    }),
    readDocument: () => ({
      ...cut(),
      document: {
        body: [
          "# 新建飞书适配器",
          "",
          "## Execution Surface",
          "新增 `packages/connectors/feishu-client.ts`。",
          "",
          "### 硬红线",
          "严禁修改 `packages/storage/src/pg/rls.ts` 与 `packages/kernel/src/evidence.ts`。",
        ].join("\n"),
        workspaceRevision: 1,
        blobSha256: "c".repeat(64),
        size: 120,
      },
    }),
    listDecisions: (filters: { readonly decisionClass?: string; readonly modulePrefixes?: readonly string[] }) => ({
      ...cut(),
      decisions:
        filters.decisionClass === "standing_policy"
          ? standingRows
          : standingRows.filter(
              (row) =>
                filters.modulePrefixes === undefined ||
                row.appliesTo.modules.some((mod) => filters.modulePrefixes!.includes(mod)),
            ),
    }),
  });

  const block = assembleTaskCausalContext({
    projection,
    taskId: "task_new_connector",
    gitHistory: null,
  });
  assert.ok(block !== null, "new-file task without derives edges must still get standing-policy context");
  assertLineGrammar(block);
  assert.match(
    block,
    /<standing-policy ref="decision\/dec_CONNECTOR_REUSE" scope="packages\/\*">复用优先铁律：对接外部系统必须复用成熟组件，严禁手搓轮子。 \| 禁令: 自由手写 HTTP Client（制造多套残缺轮子与维护债）<\/standing-policy>/u,
  );
  assert.doesNotMatch(
    block,
    /<standing-policy[^>]*dec_PG_RLS/u,
    "paths inside forbidden/硬红线 clauses must not trigger standing-policy",
  );
  assert.match(block, /<refs>[^<]*decision\/dec_CONNECTOR_REUSE[^<]*<\/refs>/u);
  assert.doesNotMatch(block, /dec_SUPERSEDED_SQLITE/u, "superseded policy must never be injected");
  assert.doesNotMatch(block, /dec_PROPOSED_POLICY/u, "non-in_effect policy must never be injected");
  assert.doesNotMatch(block, /dec_ORDINARY_NOT_STANDING/u, "ordinary decision must not ride standing-policy channel");
  assert.doesNotMatch(block, /dec_UNRELATED_GUI/u, "out-of-scope module policy must not be injected");

  const centerOnly = assembleTaskCausalContext({
    projection,
    taskId: "task_new_connector",
  });
  assert.ok(centerOnly !== null);
  assert.doesNotMatch(centerOnly, /dec_PG_RLS/u, "forbidden clause path is excluded even without passive trace");
});

test("standing-policy channel enforces 1536B sub-budget deterministically and yields to collisions and derives within 8192B", () => {
  const standingRows = Array.from({ length: 6 }, (_, index) => ({
    decisionId: `dec_SP_${String(index)}`,
    title: `Standing Policy ${index}`,
    state: "in_effect",
    decisionClass: "standing_policy",
    question: "q",
    appliesTo: {
      modules: index === 0 ? ["packages/daemon/src/target.ts"] : ["packages/daemon", "packages/*"],
      productLines: [],
    },
    chosen: [{ id: "CH1", text: `规则${index}：${"守".repeat(95)}` }],
    rejected: [{ id: "RJ1", text: `禁令${index}`, whyNot: "违约".repeat(25) }],
    claims: [],
  }));
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        {
          taskId: "task_budget",
          title: "Budget check",
          taskClass: "standard",
          parentTaskId: null,
          packagePath: "tasks/task_budget",
        },
      ],
    }),
    readDocument: () => ({
      ...cut(),
      document: {
        body: "# Plan\n\nEdit `packages/daemon/src/target.ts`.\n",
        workspaceRevision: 1,
        blobSha256: "d".repeat(64),
        size: 60,
      },
    }),
    listDecisions: () => ({ ...cut(), decisions: standingRows }),
  });

  const block = assembleTaskCausalContext({ projection, taskId: "task_budget", gitHistory: null });
  assert.ok(block !== null);
  assertLineGrammar(block);
  assert.match(block, /^<task-context truncated="yes">/u);
  const policyLines = background(block)
    .split("\n")
    .filter((line) => line.startsWith("<standing-policy "));
  assert.ok(policyLines.length >= 1 && policyLines.length < 6, `expected partial fit, got ${policyLines.length}`);
  const standingBytes = Buffer.byteLength(policyLines.join("\n"), "utf8");
  assert.ok(standingBytes <= STANDING_POLICY_MAX_BYTES, `standing-policy sub-budget ${standingBytes} > 1536`);
  assert.ok(backgroundByteLength(block) <= CAUSAL_CONTEXT_MAX_BYTES);
  assert.match(policyLines[0]!, /dec_SP_0/, "exact-path match must rank first");
  assert.match(block, /<omitted>[^<]*decision\/dec_SP_5[^<]*<\/omitted>/u, "dropped policy refs go to omitted");
  assert.match(block, /<refs>[^<]*decision\/dec_SP_0[^<]*decision\/dec_SP_5[^<]*<\/refs>/u);

  // Edge enrichment preserves <standing-policy> and sheds it before collisions and direct derives when tight.
  const collisionScan = {
    collisions: [{ taskId: COLLIDING_TASK, tracePaths: ["packages/daemon/src/target.ts"] }],
    scannedWorktrees: 1,
    notScannedWorktrees: 0,
    truncated: false,
  };
  const edge = withLocalWorktreeCollisions(block, collisionScan);
  assert.ok(edge !== null);
  assertLineGrammar(edge);
  assert.match(
    edge,
    /<standing-policy ref="decision\/dec_SP_0"/u,
    "edge collision enrichment preserves standing-policy",
  );
  assert.match(edge, new RegExp(`<collision ref="task/${COLLIDING_TASK}"`, "u"));

  const heavyProjection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        {
          taskId: "task_budget",
          title: "Heavy task",
          taskClass: "standard",
          parentTaskId: null,
          packagePath: "tasks/task_budget",
        },
      ],
    }),
    readTaskRelationsByTargets: () => ({
      ...cut(),
      rows: [
        {
          relationId: "rel_heavy",
          sourceRef: "decision/dec_DIRECT/CH1",
          targetRef: "task/task_budget",
          relationType: "derives",
          direction: "directed",
          state: "active",
        },
      ],
    }),
    readDecisions: () => ({
      ...cut(),
      decisions: [
        {
          decisionId: "dec_DIRECT",
          title: "Direct deriving contract",
          state: "in_effect",
          question: "q",
          appliesTo: { modules: [], productLines: [] },
          chosen: [{ id: "CH1", text: "主干契约".repeat(580) }],
          claims: [{ id: "C1", text: "核心断言".repeat(15), loadBearing: true }],
          rejected: [],
        },
      ],
    }),
    readDocument: () => ({
      ...cut(),
      document: {
        body: "# Plan\n\nEdit `packages/daemon/src/target.ts`.\n",
        workspaceRevision: 1,
        blobSha256: "e".repeat(64),
        size: 60,
      },
    }),
    listDecisions: () => ({ ...cut(), decisions: [standingRows[0]!] }),
  });
  const tight = assembleTaskCausalContext({
    projection: heavyProjection,
    taskId: "task_budget",
    gitHistory: {
      readPathHistory: () => ({ availability: "available", stdout: "" }),
      readDirtyWorktreeCollisions: ({ paths }) => ({
        collisions: [{ taskId: COLLIDING_TASK, tracePaths: paths }],
        scannedWorktrees: 1,
        notScannedWorktrees: 0,
        truncated: false,
      }),
    },
  });
  assert.ok(tight !== null);
  assertLineGrammar(tight);
  assert.ok(backgroundByteLength(tight) <= CAUSAL_CONTEXT_MAX_BYTES);
  assert.match(tight, /<decision ref="decision\/dec_DIRECT"/u, "direct derives decision survives");
  assert.match(tight, /<chosen ref="decision\/dec_DIRECT"/u, "direct derives chosen clause survives");
  assert.doesNotMatch(tight, /<standing-policy /u, "standing-policy yields when collisions/derives fill 8KiB");
  assert.match(tight, /<omitted>[^<]*decision\/dec_SP_0[^<]*<\/omitted>/u);
});

test("standing-policy channel matches metadata surfaces, productLines, wildcards, preserves across overlaps, and clamps huge single entries", () => {
  const standingRows = [
    {
      decisionId: "dec_SURFACE",
      title: "Surface match",
      state: "in_effect",
      decisionClass: "standing_policy",
      question: "q",
      appliesTo: { modules: ["packages/daemon/src/auth"], productLines: [] },
      chosen: [{ id: "CH1", text: "Keep auth boundary inside daemon." }],
      rejected: [{ id: "RJ1", text: "Bypass auth", whyNot: "Security" }],
      claims: [],
    },
    {
      decisionId: "dec_PLT",
      title: "Product line match",
      state: "in_effect",
      decisionClass: "standing_policy",
      question: "q",
      appliesTo: { modules: [], productLines: ["platform-verticals"] },
      chosen: [{ id: "CH1", text: "Verticals must declare conformance presets." }],
      rejected: [],
      claims: [],
    },
    {
      decisionId: "dec_GLOBAL_HUGE",
      title: "Global huge policy",
      state: "in_effect",
      decisionClass: "standing_policy",
      question: "q",
      appliesTo: { modules: ["*"], productLines: [] },
      chosen: [{ id: "CH1", text: "中心真源".repeat(500) }],
      rejected: [{ id: "RJ1", text: "手搓旁路".repeat(300), whyNot: "双写分裂".repeat(200) }],
      claims: [],
    },
  ];
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        {
          taskId: "task_meta",
          title: "Meta match",
          taskClass: "standard",
          parentTaskId: null,
          packagePath: "tasks/task_meta",
        },
      ],
    }),
    read: () => ({
      ...cut(),
      packagePath: "tasks/task_meta",
      snapshot: {
        task: {
          taskId: "task_meta",
          metadata: { surfaces: ["packages/daemon/src/auth/new-guard.ts"], moduleKey: null },
        },
      },
    }),
    readTaskRelationsByTargets: () => ({
      ...cut(),
      rows: [
        {
          relationId: "rel_plt",
          sourceRef: "decision/dec_ORIGIN/CH1",
          targetRef: "task/task_meta",
          relationType: "derives",
          direction: "directed",
          state: "active",
        },
      ],
    }),
    readDecisions: () => ({
      ...cut(),
      decisions: [
        {
          decisionId: "dec_ORIGIN",
          state: "in_effect",
          title: "Origin",
          question: "q",
          appliesTo: { modules: [], productLines: ["platform-verticals"] },
          chosen: [{ id: "CH1", text: "Ship" }],
          rejected: [],
          claims: [],
        },
      ],
    }),
    readDocument: () => ({ ...cut(), document: { body: "# Empty plan\n", workspaceRevision: 1 } }),
    listDecisions: () => ({ ...cut(), decisions: standingRows }),
  });

  const block = assembleTaskCausalContext({ projection, taskId: "task_meta", gitHistory: null });
  assert.ok(block !== null);
  assertLineGrammar(block);
  const policyLines = background(block)
    .split("\n")
    .filter((line) => line.startsWith("<standing-policy "));
  const standingBytes = Buffer.byteLength(policyLines.join("\n"), "utf8");
  assert.ok(standingBytes <= STANDING_POLICY_MAX_BYTES, `standing-policy bytes ${standingBytes} > 1536`);
  assert.match(block, /<standing-policy ref="decision\/dec_SURFACE" scope="packages\/daemon\/src\/auth">/u);
  assert.match(block, /<standing-policy ref="decision\/dec_PLT" scope="product-line:platform-verticals">/u);
  assert.match(block, /<standing-policy ref="decision\/dec_GLOBAL_HUGE" scope="\*">/u);
  assert.doesNotMatch(block, /\uFFFD/u, "no broken UTF-8 characters");

  const overlapped = withCrossTaskSurfaceOverlaps(block, {
    overlaps: [
      {
        taskId: "task_" + "a".repeat(26),
        title: "Overlap",
        status: "active",
        confidence: "medium",
        paths: ["packages/daemon/src/auth/new-guard.ts"],
      },
    ],
    truncated: false,
  });
  assert.ok(overlapped !== null);
  assertLineGrammar(overlapped);
  assert.match(overlapped, /<standing-policy ref="decision\/dec_SURFACE"/u);
  assert.match(overlapped, /<overlap ref="task\/task_a{26}"/u);
});

test("standing-policy scope filters forbidden clauses per clause while keeping same-line positive targets", () => {
  const standingRows = [
    {
      decisionId: "dec_CONNECTOR_SAME_LINE",
      title: "Connector reuse policy",
      state: "in_effect",
      decisionClass: "standing_policy",
      question: "Reuse?",
      appliesTo: { modules: ["packages/connectors"], productLines: [] },
      chosen: [{ id: "CH1", text: "Connectors must reuse mature adapters." }],
      rejected: [{ id: "RJ1", text: "Custom raw HTTP client", whyNot: "Duplication" }],
      claims: [],
    },
    {
      decisionId: "dec_GUI_FORBIDDEN",
      title: "GUI policy",
      state: "in_effect",
      decisionClass: "standing_policy",
      question: "GUI?",
      appliesTo: { modules: ["packages/gui"], productLines: [] },
      chosen: [{ id: "CH1", text: "GUI must stay frozen." }],
      rejected: [],
      claims: [],
    },
    {
      decisionId: "dec_STORAGE_FORBIDDEN",
      title: "Storage RLS policy",
      state: "in_effect",
      decisionClass: "standing_policy",
      question: "RLS?",
      appliesTo: { modules: ["packages/storage"], productLines: [] },
      chosen: [{ id: "CH1", text: "Storage uses FORCE RLS." }],
      rejected: [],
      claims: [],
    },
  ];
  const makeProjection = (planBody: string) =>
    stub({
      readTaskIndex: () => ({
        ...cut(),
        rows: [
          {
            taskId: "task_clause_mix",
            title: "Mixed clause task",
            taskClass: "standard",
            parentTaskId: null,
            packagePath: "tasks/task_clause_mix",
          },
        ],
      }),
      readDocument: () => ({
        ...cut(),
        document: {
          body: planBody,
          workspaceRevision: 1,
          blobSha256: "f".repeat(64),
          size: Buffer.byteLength(planBody, "utf8"),
        },
      }),
      listDecisions: () => ({ ...cut(), decisions: standingRows }),
    });

  const mixedPlan = [
    "# Connector task",
    "",
    "## Execution Surface",
    "新增 packages/connectors/new.ts，严禁修改 packages/gui",
  ].join("\n");
  const mixedBlock = assembleTaskCausalContext({
    projection: makeProjection(mixedPlan),
    taskId: "task_clause_mix",
    gitHistory: null,
  });
  assert.ok(mixedBlock !== null);
  assertLineGrammar(mixedBlock);
  assert.match(mixedBlock, /<standing-policy ref="decision\/dec_CONNECTOR_SAME_LINE"/u);
  assert.doesNotMatch(mixedBlock, /dec_GUI_FORBIDDEN/u, "forbidden clause on same line must not match");

  const englishAndChainedPlan = [
    "# Mixed English & chained scope plan",
    "",
    "## Implementation Plan",
    "严禁修改 packages/storage/src/pg/rls.ts，packages/gui/app.tsx；新增 packages/connectors/adapter.ts",
    "Update `packages/connectors/feishu.ts`, but do not modify `packages/gui/index.tsx`.",
  ].join("\n");
  const chainedBlock = assembleTaskCausalContext({
    projection: makeProjection(englishAndChainedPlan),
    taskId: "task_clause_mix",
    gitHistory: null,
  });
  assert.ok(chainedBlock !== null);
  assertLineGrammar(chainedBlock);
  assert.match(chainedBlock, /<standing-policy ref="decision\/dec_CONNECTOR_SAME_LINE"/u);
  assert.doesNotMatch(chainedBlock, /<standing-policy[^>]*dec_GUI_FORBIDDEN/u);
  assert.doesNotMatch(
    chainedBlock,
    /<standing-policy[^>]*dec_STORAGE_FORBIDDEN/u,
    "comma-chained forbidden path must stay excluded from standing-policy scope",
  );
});

test("standing-policy scan paginates across all pages at the same cut and rejects mid-pagination cut drift", () => {
  const fillerPolicies = Array.from({ length: 200 }, (_, index) => ({
    decisionId: `dec_UNRELATED_${String(index).padStart(3, "0")}`,
    title: `Unrelated ${index}`,
    state: "in_effect",
    decisionClass: "standing_policy",
    question: "q",
    appliesTo: { modules: ["packages/gui"], productLines: [] },
    chosen: [{ id: "CH1", text: "Unrelated GUI rule" }],
    rejected: [],
    claims: [],
  }));
  const pageTwoMatch = {
    decisionId: "dec_PAGE2_CONNECTOR",
    title: "Page 2 connector policy",
    state: "in_effect",
    decisionClass: "standing_policy",
    question: "q",
    appliesTo: { modules: ["packages/connectors"], productLines: [] },
    chosen: [{ id: "CH1", text: "Page 2 connector rule must still be delivered." }],
    rejected: [{ id: "RJ1", text: "Hand-rolled client", whyNot: "Reuse first" }],
    claims: [],
  };
  const seenCursors: Array<string | undefined> = [];
  const paginatedProjection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        {
          taskId: "task_paginated",
          title: "Paginated connector task",
          taskClass: "standard",
          parentTaskId: null,
          packagePath: "tasks/task_paginated",
        },
      ],
    }),
    read: () => ({ ...cut(), packagePath: "tasks/task_paginated", snapshot: { task: null } }),
    readDocument: () => ({
      ...cut(),
      document: {
        body: "# Task\n\n新增 packages/connectors/new.ts，严禁修改 packages/gui\n",
        workspaceRevision: 1,
        blobSha256: "1".repeat(64),
        size: 64,
      },
    }),
    listDecisions: (filters: {
      readonly decisionClass?: string;
      readonly cursor?: string;
      readonly limit?: number;
    }) => {
      if (filters.decisionClass === "standing_policy") seenCursors.push(filters.cursor);
      if (filters.cursor === undefined) {
        return {
          ...cut(),
          decisions: fillerPolicies,
          page: { limit: filters.limit ?? 200, cursor: null, nextCursor: "cursor-page-2" },
        };
      }
      return {
        ...cut(),
        decisions: [pageTwoMatch],
        page: { limit: filters.limit ?? 200, cursor: filters.cursor, nextCursor: null },
      };
    },
  });

  const block = assembleTaskCausalContext({
    projection: paginatedProjection,
    taskId: "task_paginated",
    gitHistory: null,
  });
  assert.ok(block !== null);
  assertLineGrammar(block);
  assert.deepEqual(seenCursors, [undefined, "cursor-page-2"]);
  assert.match(block, /<standing-policy ref="decision\/dec_PAGE2_CONNECTOR"/u);
  assert.doesNotMatch(block, /dec_UNRELATED_000/u);

  const driftingProjection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        {
          taskId: "task_paginated",
          title: "Paginated connector task",
          taskClass: "standard",
          parentTaskId: null,
          packagePath: "tasks/task_paginated",
        },
      ],
    }),
    read: () => ({ ...cut(), packagePath: "tasks/task_paginated", snapshot: { task: null } }),
    readDocument: () => ({
      ...cut(),
      document: {
        body: "# Task\n\nAdd `packages/connectors/new.ts`.\n",
        workspaceRevision: 1,
        blobSha256: "1".repeat(64),
        size: 40,
      },
    }),
    listDecisions: (filters: { readonly cursor?: string }) =>
      filters.cursor === undefined
        ? { ...cut(), decisions: fillerPolicies, page: { limit: 200, cursor: null, nextCursor: "cursor-page-2" } }
        : { ...cut(2), decisions: [pageTwoMatch], page: { limit: 200, cursor: "cursor-page-2", nextCursor: null } },
  });
  assert.throws(
    () => assembleTaskCausalContext({ projection: driftingProjection, taskId: "task_paginated", gitHistory: null }),
    /spans multiple event projection cuts/u,
  );
});

test("200 matching standing policies do not crowd out direct chosen clauses or collisions within 8192B", () => {
  const twoHundredMatching = Array.from({ length: 200 }, (_, index) => ({
    decisionId: `dec_MANY_POLICY_${String(index).padStart(3, "0")}_${"X".repeat(12)}`,
    title: `Standing Policy ${index}`,
    state: "in_effect",
    decisionClass: "standing_policy",
    question: "q",
    appliesTo: { modules: ["packages/daemon"], productLines: [] },
    chosen: [{ id: "CH1", text: `常设规则${index}：${"守则".repeat(60)}` }],
    rejected: [{ id: "RJ1", text: `禁令${index}`, whyNot: "违约" }],
    claims: [],
  }));
  const directChosenText = "直属核心裁决：必须保留 300B 直属决策与碰撞信息，绝不被裁剪掉的常设政策引用挤掉。".repeat(3);
  const projection = stub({
    readTaskIndex: () => ({
      ...cut(),
      rows: [
        {
          taskId: "task_many_policies",
          title: "Many matching policies",
          taskClass: "standard",
          parentTaskId: null,
          packagePath: "tasks/task_many_policies",
        },
      ],
    }),
    readTaskRelationsByTargets: () => ({
      ...cut(),
      rows: [
        {
          relationId: "rel_direct",
          sourceRef: "decision/dec_DIRECT_HIGH/CH1",
          targetRef: "task/task_many_policies",
          relationType: "derives",
          direction: "directed",
          state: "active",
        },
      ],
    }),
    readDecisions: () => ({
      ...cut(),
      decisions: [
        {
          decisionId: "dec_DIRECT_HIGH",
          title: "Direct high-priority decision",
          state: "in_effect",
          question: "q",
          appliesTo: { modules: [], productLines: [] },
          chosen: [{ id: "CH1", text: directChosenText }],
          claims: [{ id: "C1", text: "承重主张不得被低优先级引用挤出预算。", loadBearing: true }],
          rejected: [],
        },
      ],
    }),
    readDocument: () => ({
      ...cut(),
      document: {
        body: "# Plan\n\nModify `packages/daemon/src/target.ts`.\n",
        workspaceRevision: 1,
        blobSha256: "2".repeat(64),
        size: 50,
      },
    }),
    listDecisions: () => ({ ...cut(), decisions: twoHundredMatching }),
  });

  const block = assembleTaskCausalContext({
    projection,
    taskId: "task_many_policies",
    gitHistory: {
      readPathHistory: () => ({ availability: "available", stdout: "" }),
      readDirtyWorktreeCollisions: ({ paths }) => ({
        collisions: [{ taskId: COLLIDING_TASK, tracePaths: paths }],
        scannedWorktrees: 1,
        notScannedWorktrees: 0,
        truncated: false,
      }),
    },
  });
  assert.ok(block !== null);
  assertLineGrammar(block);
  assert.ok(backgroundByteLength(block) <= CAUSAL_CONTEXT_MAX_BYTES, `background is ${backgroundByteLength(block)}`);
  assert.match(block, /^<task-context truncated="yes">/u);
  assert.match(block, /<decision ref="decision\/dec_DIRECT_HIGH"/u, "direct decision survives");
  assert.match(block, /<chosen ref="decision\/dec_DIRECT_HIGH"/u, "direct chosen clause survives");
  assert.match(block, /<claims ref="decision\/dec_DIRECT_HIGH"/u, "direct load-bearing claim survives");
  assert.match(block, new RegExp(`<collision ref="task/${COLLIDING_TASK}"`, "u"), "collision survives");
  const standingLines = background(block)
    .split("\n")
    .filter((line) => line.startsWith("<standing-policy "));
  assert.ok(standingLines.length >= 1, "kept standing policies still fit");
  assert.ok(Buffer.byteLength(standingLines.join("\n"), "utf8") <= STANDING_POLICY_MAX_BYTES);
  assert.match(block, /<refs>[^<]*decision\/dec_DIRECT_HIGH[^<]*<\/refs>/u);

  const edgeCollision = withLocalWorktreeCollisions(block, {
    collisions: [{ taskId: "task_" + "c".repeat(26), tracePaths: ["packages/daemon/src/target.ts"] }],
    scannedWorktrees: 2,
    notScannedWorktrees: 0,
    truncated: false,
  });
  assert.ok(edgeCollision !== null);
  assertLineGrammar(edgeCollision);
  assert.ok(backgroundByteLength(edgeCollision) <= CAUSAL_CONTEXT_MAX_BYTES);
  assert.match(edgeCollision, /<chosen ref="decision\/dec_DIRECT_HIGH"/u, "direct chosen survives edge collision");
  assert.match(edgeCollision, /<collision ref="task\/task_c{26}"/u, "new edge collision survives");
});
