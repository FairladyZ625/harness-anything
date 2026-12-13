// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  extractDeclaredWritePaths,
  extractReferencedCodePaths,
  GIT_HISTORY_FORMAT,
  normalizeTraceTargetPath,
  parseBranchCollisions,
  parseGitHistory,
  selectPassiveTraceContext,
  selectReviewTraceContext,
  traceFileCausalHistory,
  traceModulePrefixes,
  type GitHistoryPort,
  type TraceProjection,
} from "../src/queries/file-trace-read.ts";
import type { StandingPolicyIndexRow } from "../src/queries/standing-policy-index.ts";

const TASK_A = "task_aaaaaaaaaaaaaaaaaaaaaaaaaa",
  TASK_B = "task_bbbbbbbbbbbbbbbbbbbbbbbbbb",
  TASK_C = "task_cccccccccccccccccccccccccc",
  MERGE = "1".repeat(40),
  SQUASH = "2".repeat(40),
  PARENT = "3".repeat(40),
  PATH = "packages/daemon/src/daemon-host/fact-observed-commit.ts";

const cut = (revision = 7) => ({ status: "ready" as const, watermark: revision, sourceRevision: revision });

function decision(decisionId: string, state: string, modules: readonly string[], whyNot = "") {
  return {
    decisionId,
    title: `${decisionId} title`,
    state,
    question: "q",
    appliesTo: { modules, productLines: [] },
    chosen: [{ id: "CH1", text: `${decisionId} chosen` }],
    rejected: whyNot ? [{ id: "RJ1", text: "static anchors", whyNot }] : [],
    claims: [],
  };
}

function factRow(factId: string, evidenceSource: string, extra: Record<string, unknown> = {}) {
  return {
    ref: `fact/${factId}`,
    factId,
    statement: `${factId} statement`,
    evidenceSource,
    domainTypes: ["architecture.invariant"],
    archived: false,
    invalidated: false,
    ...extra,
  };
}

function gitLog(records: readonly { sha: string; parents: string; subject: string; files: readonly string[] }[]) {
  assert.equal(GIT_HISTORY_FORMAT, "%x1e%H%x1f%P%x1f%s");
  return records.map((r) => `\x1e${r.sha}\x1f${r.parents}\x1f${r.subject}\n\n${r.files.join("\n")}\n`).join("");
}

function fixture(options: { readonly revision?: (call: string) => number } = {}) {
  const calls: { method: string; args: unknown }[] = [],
    at = (method: string) => cut(options.revision?.(method) ?? 7);
  const projection = {
    readCut: () => at("readCut"),
    readTaskIndex: (query: { taskIds?: string[]; submissionCommitShas?: string[] }) => {
      calls.push({ method: "readTaskIndex", args: query });
      const rows = [
        { taskId: TASK_A, title: "Restore observed commit", status: "done", packagePath: "tasks/a" },
        {
          taskId: TASK_B,
          title: "Squashed fix",
          status: "done",
          packagePath: "tasks/b",
          submissionCommitShas: [SQUASH],
        },
        { taskId: TASK_C, title: "Concurrent edit", status: "active", packagePath: "tasks/c" },
      ];
      return {
        ...at("readTaskIndex"),
        rows: query.submissionCommitShas
          ? rows.filter((row) => row.submissionCommitShas?.some((sha) => query.submissionCommitShas!.includes(sha)))
          : rows.filter((row) => query.taskIds?.includes(row.taskId)),
      };
    },
    readTaskRelationsByTargets: (refs: readonly string[], type: string) => {
      calls.push({ method: "readTaskRelationsByTargets", args: { refs, type } });
      return {
        ...at("readTaskRelationsByTargets"),
        rows: refs.includes(`task/${TASK_A}`)
          ? [
              {
                sourceRef: "decision/dec_LINEAGE/CH1",
                targetRef: `task/${TASK_A}`,
                state: "active",
                direction: "directed",
              },
            ]
          : [],
      };
    },
    listDecisions: (filters: Record<string, unknown>) => {
      calls.push({ method: "listDecisions", args: filters });
      return {
        ...at("listDecisions"),
        decisions: [
          decision("dec_MODULE", "in_effect", ["packages/daemon/src/"], "Static file anchors rot."),
          decision("dec_PLAIN", "in_effect", ["packages/daemon"]),
        ],
      };
    },
    readDecisions: (ids: readonly string[], withBody?: boolean) => {
      calls.push({ method: "readDecisions", args: { ids, withBody } });
      return { ...at("readDecisions"), decisions: [decision("dec_LINEAGE", "superseded", [])] };
    },
    searchFacts: (filters: Record<string, unknown>) => {
      calls.push({ method: "searchFacts", args: filters });
      return {
        ...at("searchFacts"),
        facts: filters.evidenceSourcePaths
          ? [factRow("F-00000001", `${PATH}:15-29`), factRow("F-00000002", PATH, { archived: true })]
          : [factRow("F-00000003", "elsewhere", { observedCommit: MERGE })],
      };
    },
  } as unknown as TraceProjection;
  return { projection, calls };
}

function port(overrides: Partial<GitHistoryPort> = {}) {
  const invocations: { method: string; input: unknown }[] = [];
  const gitHistory: GitHistoryPort = {
    readPathHistory: (input) => {
      invocations.push({ method: "readPathHistory", input });
      return {
        availability: "available",
        stdout: gitLog([
          {
            sha: MERGE,
            parents: `${PARENT} ${"4".repeat(40)}`,
            subject: `Merge pull request #3809 from o/${TASK_A}`,
            files: [PATH],
          },
          { sha: SQUASH, parents: PARENT, subject: "fix(daemon): keep observed commit (#3805)", files: [PATH] },
        ]),
      };
    },
    readBranchCollisions: (input) => {
      invocations.push({ method: "readBranchCollisions", input });
      return {
        availability: "available",
        stdout: `\x1e${"5".repeat(40)}\x1frefs/heads/${TASK_C}\0\n${PATH}\0\x1e${"6".repeat(40)}\x1frefs/heads/${TASK_C}\0\n${PATH}\0\x1e${"7".repeat(40)}\x1fHEAD\0`,
      };
    },
    ...overrides,
  };
  return { gitHistory, invocations };
}

test("trace paths normalize to repository-relative POSIX form and reject escapes", () => {
  assert.deepEqual(normalizeTraceTargetPath("packages\\daemon\\src\\a.ts"), {
    ok: true,
    path: "packages/daemon/src/a.ts",
  });
  assert.deepEqual(normalizeTraceTargetPath("  ././tools/gates/x.mjs "), { ok: true, path: "tools/gates/x.mjs" });
  for (const raw of [
    "",
    "   ",
    "../outside.ts",
    "a/../b.ts",
    "/etc/passwd",
    "C:\\evil.ts",
    "c:/evil.ts",
    "a//b.ts",
    "a/./b.ts",
    42,
    null,
    "a\0b",
  ]) {
    const result = normalizeTraceTargetPath(raw);
    assert.equal(result.ok, false, JSON.stringify(raw));
    if (!result.ok) assert.equal(result.code, "invalid_trace_path");
  }
  assert.deepEqual(traceModulePrefixes("packages/storage/src/pg/x.ts"), [
    "packages",
    "packages/storage",
    "packages/storage/src",
    "packages/storage/src/pg",
    "packages/storage/src/pg/x.ts",
  ]);
});

test("plan path extraction deduplicates, strips line anchors, skips ledger paths and caps at five", () => {
  const plan = [
    "Edit `packages/daemon/src/a.ts:12-30` and packages/daemon/src/a.ts#L4 again.",
    "Read `harness/tasks/x/task_plan.md`, https://example.com/x.ts and `tasks/y/z.md`.",
    "Then `packages\\storage\\src\\b.ts`, tools/gates/c.mjs, (packages/kernel/src/d.ts), `packages/cli/src/e.ts`,",
    "`packages/application/src/f.ts` and `packages/gui/src/g.tsx`.",
  ].join("\n");
  assert.deepEqual(extractReferencedCodePaths(plan), [
    "packages/daemon/src/a.ts",
    "packages/storage/src/b.ts",
    "tools/gates/c.mjs",
    "packages/kernel/src/d.ts",
    "packages/cli/src/e.ts",
  ]);
  assert.deepEqual(extractReferencedCodePaths(""), []);
});

test("parseGitHistory keeps full SHAs, PR numbers, task ids and touched files", () => {
  const [merge, squash] = parseGitHistory(
    port().gitHistory.readPathHistory({ paths: [PATH], maxCommits: 2 }).stdout as string,
  );
  assert.equal(merge?.commitSha, MERGE);
  assert.equal(merge?.prNumber, 3809);
  assert.equal(merge?.taskId, TASK_A);
  assert.deepEqual(merge?.files, [PATH]);
  assert.equal(squash?.prNumber, 3805);
  assert.equal(squash?.taskId, null);
});

test("declared paths follow write sections, skip prohibitions and normalize multilingual repository paths", () => {
  const plan = [
    "## Brief",
    "Mention `legacy/brief.py`.",
    "## Context",
    "Read `legacy/context.py`.",
    "## Required Reading",
    "Read `legacy/required.py`.",
    "## Execution Surface",
    "- 允许写入 `service\\main\\Worker.java`, `pom.xml` and web/components/Panel.vue; do not modify `web/frozen.vue`.",
    "- **禁区**：`legacy/frozen.py`",
    "  - `legacy/continued.py`",
    "- Forbidden: `legacy/other.py`",
    "- `legacy/reversed.py` 不得修改；写入 `native/include/main.hpp`。",
    "- Edit `packages/storage/src/migration/**`, service/generated/* and `service/generated/`.",
    "- Edit `artifacts/report.md`, `./harness/task.md` and `https://example.org/path.rs`.",
    "### Forbidden paths",
    "- `legacy/subsection.py`",
    "## Implementation Plan",
    "- Edit crates/worker/src/lib.rs and `cmd/worker/main.go:7`.",
    "## Constraints",
    "- `legacy/constraint.py`",
    "## Evidence Protocol",
    "- `legacy/evidence.py`",
  ].join("\n");
  assert.deepEqual(extractDeclaredWritePaths(plan), [
    "service/main/Worker.java",
    "web/components/Panel.vue",
    "native/include/main.hpp",
    "packages/storage/src/migration/",
    "service/generated/",
    "crates/worker/src/lib.rs",
    "cmd/worker/main.go",
    "pom.xml",
  ]);
  assert.deepEqual(extractDeclaredWritePaths(plan, 2), ["service/main/Worker.java", "web/components/Panel.vue"]);
  assert.deepEqual(extractReferencedCodePaths("Read service/main/Worker.java and web/components/Panel.vue."), [
    "service/main/Worker.java",
    "web/components/Panel.vue",
  ]);
});

test("a lightweight plan uses Brief and Context and places manifest paths after business paths", () => {
  const plan = [
    "## Brief",
    "Edit `package.json`, `Cargo.toml` and backend/src/main.c.",
    "## Context",
    "Also `ops/config/app.properties`, `go.mod` and `backend/index.ts`.",
    "## Implementation Plan",
    "Ignore `other/plan.py`.",
  ].join("\n");
  assert.deepEqual(extractDeclaredWritePaths(plan), [
    "backend/src/main.c",
    "ops/config/app.properties",
    "package.json",
    "Cargo.toml",
    "go.mod",
    "backend/index.ts",
  ]);
});

test("branch collisions attribute canonical submit refs to their task", () => {
  const ref = `refs/harness/delivery/submit/${TASK_C}`;
  assert.deepEqual(
    [...parseBranchCollisions(`\x1e${SQUASH}\x1f${ref}\0\n${PATH}\0`, [PATH, "other/file.ts"])],
    [[TASK_C, { branch: ref, commits: 1, tracePaths: new Set([PATH]) }]],
  );
});

test("ha trace resolves tasks by merge subject and by indexed submission SHA, with redlines, facts and collisions", () => {
  const { projection, calls } = fixture(),
    { gitHistory, invocations } = port(),
    result = traceFileCausalHistory({
      projection,
      path: "packages\\daemon\\src\\daemon-host\\fact-observed-commit.ts",
      limit: "15",
      gitHistory,
    });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.path, PATH);
  assert.deepEqual(result.git, { availability: "available" });
  assert.deepEqual(result.projectionCut, cut());
  assert.deepEqual(
    result.touchHistory.map((touch) => [touch.prNumber, touch.taskId, touch.taskStatus]),
    [
      [3809, TASK_A, "done"],
      [3805, TASK_B, "done"],
    ],
  );
  assert.deepEqual(
    result.decisions.map((entry) => [entry.decisionId, entry.state, entry.viaTaskIds, entry.viaModulePrefix]),
    [
      ["dec_MODULE", "in_effect", [], "packages/daemon/src"],
      ["dec_PLAIN", "in_effect", [], "packages/daemon"],
      ["dec_LINEAGE", "superseded", [TASK_A], null],
    ],
  );
  assert.deepEqual(result.decisions[0]?.rejected, [
    { id: "RJ1", summary: "static anchors", whyNot: "Static file anchors rot." },
  ]);
  assert.deepEqual(
    result.facts.map((entry) => [entry.factId, entry.matchReason]),
    [
      ["F-00000001", "evidence_source"],
      ["F-00000003", "observed_commit"],
    ],
    "archived facts never surface",
  );
  assert.deepEqual(result.activeTasks, [
    {
      taskId: TASK_C,
      title: "Concurrent edit",
      status: "active",
      branch: TASK_C,
      commits: 2,
      matchReason: "branch_diff",
    },
  ]);
  // Exactly two Git processes for `ha trace`: one batched history and one collision radar.
  assert.deepEqual(
    invocations.map((entry) => entry.method),
    ["readPathHistory", "readBranchCollisions"],
  );
  assert.deepEqual(invocations[0]?.input, { paths: [PATH], maxCommits: 15 });
  // Every projection read is bounded: an id/SHA probe, or an explicit page with no bodies.
  for (const call of calls) {
    if (call.method === "readTaskIndex") {
      const query = call.args as { taskIds?: unknown[]; submissionCommitShas?: unknown[] };
      assert.ok(query.taskIds !== undefined || query.submissionCommitShas !== undefined, JSON.stringify(query));
    }
    if (call.method === "listDecisions") {
      const filters = call.args as Record<string, unknown>;
      if (filters.search === undefined) {
        assert.deepEqual(filters.modulePrefixes, traceModulePrefixes(PATH));
        assert.equal(filters.withBody, false);
        assert.ok(filters.state === "in_effect" || filters.state === "superseded");
        assert.equal(filters.limit, 20);
      } else {
        assert.ok(filters.state === "in_effect" || filters.state === "superseded");
        assert.equal(filters.withBody, false);
        assert.equal(filters.limit, 20);
      }
    }
    if (call.method === "readDecisions") assert.equal((call.args as { withBody?: boolean }).withBody, false);
    if (call.method === "searchFacts") {
      const filters = call.args as Record<string, unknown>;
      assert.equal(filters.limit, 20);
      assert.equal(filters.query, undefined, "no unindexed full-text scan");
    }
  }
  assert.deepEqual(
    calls.find((call) => call.method === "readTaskIndex" && "submissionCommitShas" in (call.args as object))?.args,
    { submissionCommitShas: [SQUASH, PARENT] },
  );
});

test("ha trace returns indexed standing-policy matches and states the superseded filter", () => {
  const { projection, calls } = fixture(),
    activePolicy = {
      ...decision("dec_STANDING", "in_effect", ["packages/daemon/src"]),
      decisionClass: "standing_policy",
    } as StandingPolicyIndexRow,
    supersededPolicy = {
      ...decision("dec_OLD", "superseded", ["packages/daemon/src"]),
      decisionClass: "standing_policy",
    } as StandingPolicyIndexRow,
    reviewableProjection = {
      ...projection,
      listDecisions: (filters: Record<string, unknown>) => {
        calls.push({ method: "listDecisions", args: filters });
        return { ...cut(), decisions: filters.state === "superseded" ? [supersededPolicy] : [activePolicy] };
      },
    } as unknown as TraceProjection,
    result = traceFileCausalHistory({
      projection: reviewableProjection,
      path: PATH,
      gitHistory: { readPathHistory: () => ({ availability: "available", stdout: "" }) },
    });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(
    result.standingPolicies.map(({ decisionId, matchReason }) => [decisionId, matchReason]),
    [["dec_STANDING", "module_prefix"]],
  );
  assert.equal(result.supersededPoliciesFiltered, true);
  assert.ok(calls.some((call) => (call.args as Record<string, unknown>).search === "observed"));
});

test("git failures surface as structured unavailability while projection-only lookups still answer", () => {
  const { projection } = fixture(),
    { gitHistory } = port({
      readPathHistory: () => ({
        availability: "unavailable",
        reason: "git_log_failed",
        message: "git log failed (exit 128): fatal: bad object HEAD",
      }),
      readBranchCollisions: () => ({ availability: "unavailable", reason: "git_log_failed", message: "same" }),
    }),
    result = traceFileCausalHistory({ projection, path: PATH, gitHistory });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.git, {
    availability: "unavailable",
    reason: "git_log_failed",
    message: "git log failed (exit 128): fatal: bad object HEAD",
  });
  assert.deepEqual(result.touchHistory, []);
  assert.deepEqual(result.activeTasks, []);
  assert.deepEqual(
    result.decisions.map((entry) => entry.decisionId),
    ["dec_MODULE", "dec_PLAIN"],
  );
  const centerCell = traceFileCausalHistory({ projection, path: PATH, gitHistory: null });
  assert.equal(
    centerCell.ok && centerCell.git.availability === "unavailable" && centerCell.git.reason,
    "git_worktree_unavailable",
  );
});

test("invalid paths and limits are rejected before any Git process or projection read", () => {
  const { projection, calls } = fixture(),
    { gitHistory, invocations } = port();
  for (const [path, limit] of [
    ["../escape.ts", undefined],
    ["C:\\evil.ts", undefined],
    [PATH, 0],
    [PATH, 201],
    [PATH, "1.5"],
  ] as const) {
    const result = traceFileCausalHistory({ projection, path, limit, gitHistory });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, "invalid_trace_path");
  }
  assert.equal(invocations.length, 0);
  assert.equal(calls.length, 0);
});

test("reads from different projection cuts fail closed", () => {
  const { projection } = fixture({ revision: (method) => (method === "searchFacts" ? 8 : 7) }),
    { gitHistory } = port();
  assert.throws(
    () => traceFileCausalHistory({ projection, path: PATH, gitHistory }),
    /multiple event projection cuts/u,
  );
});

test("serving runtime context batches every plan path into one Git process and dedupes the forward context", () => {
  const { projection } = fixture(),
    { gitHistory, invocations } = port(),
    plan = [
      `\`${PATH}\``,
      "`packages/daemon/src/b.ts` `packages/daemon/src/c.ts` `packages/daemon/src/d.ts`",
      "`packages/daemon/src/e.ts` `packages/daemon/src/f.ts`",
    ].join("\n"),
    selection = selectPassiveTraceContext({
      projection,
      planBody: plan,
      gitHistory: { readPathHistory: gitHistory.readPathHistory },
      excludeDecisionIds: ["dec_PLAIN"],
      excludeFactRefs: ["fact/F-00000003"],
      maxDecisions: 2,
      maxFacts: 3,
    });
  assert.ok(selection !== null);
  assert.deepEqual(
    invocations.map((entry) => entry.method),
    ["readPathHistory"],
    "dispatch spends at most one Git process (gitProcesses <= 1)",
  );
  assert.equal((invocations[0]?.input as { paths: string[] }).paths.length, 5);
  assert.deepEqual(
    selection.decisions.map((entry) => entry.decisionId),
    ["dec_MODULE"],
    "only in-effect decisions not already in the forward context",
  );
  assert.deepEqual(
    selection.facts.map((entry) => entry.ref),
    ["fact/F-00000001"],
  );
  assert.equal(
    selectPassiveTraceContext({
      projection,
      planBody: "No code paths here.",
      gitHistory,
      excludeDecisionIds: [],
      excludeFactRefs: [],
      maxDecisions: 2,
      maxFacts: 3,
    }),
    null,
  );
  assert.equal(invocations.length, 1, "a plan without code paths spawns no Git process");
});

test("selectReviewTraceContext handles 20+ changed paths with zero Git calls, ranks by path depth (<=10), and filters archived/unfinalized facts", () => {
  const changedPaths = Array.from(
    { length: 22 },
    (_, i) => `packages/application/src/queries/mod-${String(i).padStart(2, "0")}.ts`,
  );
  const manyDecisions = [
    decision("dec_ROOT", "in_effect", ["packages"], "Broad root redline"),
    decision("dec_PKG", "in_effect", ["packages/application"]),
    decision("dec_SRC", "in_effect", ["packages/application/src"]),
    decision("dec_QUERIES", "in_effect", ["packages/application/src/queries"]),
    decision("dec_EXACT_FILE", "in_effect", ["packages/application/src/queries/mod-19.ts"]),
    decision("dec_EXACT_REDLINE", "in_effect", ["packages/application/src/queries/mod-20.ts"], "Exact file redline"),
    decision("dec_DRAFT", "draft", ["packages/application/src/queries/mod-21.ts"]),
    ...Array.from({ length: 8 }, (_, idx) =>
      decision(`dec_EXTRA_${String(idx).padStart(2, "0")}`, "in_effect", [
        `packages/application/src/queries/mod-${String(idx).padStart(2, "0")}.ts`,
      ]),
    ),
  ];

  const projection = {
    readCut: () => cut(11),
    readTaskIndex: (query: { taskIds?: string[] }) => ({
      ...cut(11),
      rows: [
        { taskId: TASK_A, title: "Finalized task", status: "done", packagePath: "tasks/a" },
        { taskId: TASK_C, title: "Unfinalized active task", status: "active", packagePath: "tasks/c" },
      ].filter((row) => query.taskIds?.includes(row.taskId)),
    }),
    readTaskRelationsByTargets: () => ({ ...cut(11), rows: [] }),
    listDecisions: () => ({ ...cut(11), decisions: manyDecisions }),
    readDecisions: () => ({ ...cut(11), decisions: [] }),
    searchFacts: () => ({
      ...cut(11),
      facts: [
        factRow("F-10000001", "packages/application/src/queries/mod-18.ts:10-20", { taskId: TASK_A }),
        factRow("F-10000002", "packages/application/src/queries/mod-19.ts", { archived: true, taskId: TASK_A }),
        factRow("F-10000003", "packages/application/src/queries/mod-20.ts", { invalidated: true, taskId: TASK_A }),
        factRow("F-10000004", "packages/application/src/queries/mod-21.ts", { taskId: TASK_C }),
        factRow("F-10000005", "packages/application/src/queries/mod-00.ts"),
      ],
    }),
  } as unknown as TraceProjection;

  const result = selectReviewTraceContext({
    projection,
    changedPaths: [...changedPaths, "../escape.ts", "packages\\application\\src\\queries\\mod-00.ts"],
  });

  assert.equal(result.schema, "review-trace-context/v1");
  assert.equal(result.paths.length, 22, "no 5-file cap for PR diff review activation");
  assert.deepEqual(result.projectionCut, cut(11));
  assert.equal(result.decisions.length, 10, "default maxDecisions caps at 10");
  assert.ok(
    result.decisions.every((d) => d.state === "in_effect"),
    "only in-effect decisions are activated",
  );
  assert.equal(result.decisions[0]?.decisionId, "dec_EXACT_REDLINE", "deepest path + redline ranks highest");
  assert.ok(
    !result.decisions.some((d) => d.decisionId === "dec_ROOT"),
    "shallowest root decision is shed when >10 deeper decisions match",
  );
  assert.deepEqual(
    result.facts.map((f) => f.factId),
    ["F-10000001", "F-10000005"],
    "archived, invalidated, and unfinalized-task facts are filtered out while finalized and standalone facts remain",
  );
});

test("selectReviewTraceContext fails closed on mixed projection cuts", () => {
  const { projection } = fixture({ revision: (method) => (method === "searchFacts" ? 9 : 7) });
  assert.throws(
    () =>
      selectReviewTraceContext({
        projection,
        changedPaths: [PATH],
      }),
    /multiple event projection cuts/u,
  );
});

test("review trace caps explicit decision limits at the trace section size", () => {
  const { projection, calls } = fixture(),
    manyDecisions = Array.from({ length: 25 }, (_, i) => ({
      ...decision(`dec_${i}`, "in_effect", [PATH]),
      decisionClass: "standing_policy",
    })),
    reviewProjection = {
      ...projection,
      listDecisions: (filters: Record<string, unknown>) => {
        calls.push({ method: "listDecisions", args: filters });
        return {
          ...cut(),
          decisions: filters.state === "in_effect" && filters.search === undefined ? manyDecisions : [],
        };
      },
    } as unknown as TraceProjection,
    result = selectReviewTraceContext({
      projection: reviewProjection,
      changedPaths: [PATH],
      maxDecisions: Number.MAX_SAFE_INTEGER,
    });

  assert.equal(result.decisions.length, 20);
  assert.equal(result.standingPolicies.length, 20);
  const moduleRead = calls.find((call) => {
    const filters = call.args as Record<string, unknown>;
    return call.method === "listDecisions" && filters.modulePrefixes !== undefined && filters.state === "in_effect";
  });
  assert.equal((moduleRead?.args as Record<string, unknown> | undefined)?.limit, 80);
});

test("review trace connects bounded decision FTS probes to the standing-policy index", () => {
  const { projection, calls } = fixture(),
    activePolicy = {
      ...decision("dec_THEME", "in_effect", []),
      decisionClass: "standing_policy",
    } as StandingPolicyIndexRow,
    ordinary = {
      ...decision("dec_ORDINARY", "in_effect", []),
      decisionClass: "ordinary",
    } as StandingPolicyIndexRow,
    reviewProjection = {
      ...projection,
      listDecisions: (filters: Record<string, unknown>) => {
        calls.push({ method: "listDecisions", args: filters });
        if (filters.state === "superseded")
          return {
            ...cut(),
            decisions:
              filters.search === undefined
                ? []
                : [
                    {
                      ...decision("dec_THEME_OLD", "superseded", []),
                      title: "Merge strategy before the active policy",
                      decisionClass: "standing_policy",
                    } as StandingPolicyIndexRow,
                  ],
          };
        if (filters.search !== undefined) {
          return {
            ...cut(),
            decisions:
              filters.search === "merge"
                ? [activePolicy, ordinary]
                : filters.search === "strategy"
                  ? [activePolicy]
                  : [],
          };
        }
        return { ...cut(), decisions: [] };
      },
    } as unknown as TraceProjection,
    result = selectReviewTraceContext({
      projection: reviewProjection,
      changedPaths: [
        "packages/application/src/queries/merge-strategy.ts",
        "packages/application/src/queries/merge-strategy-alpha-beta-delta-echo-foxtrot-golf-hotel-india-juliet-kilo.ts",
      ],
    });

  assert.deepEqual(
    result.standingPolicies.map(({ decisionId, matchReason, matchedTopics }) => [
      decisionId,
      matchReason,
      matchedTopics,
    ]),
    [["dec_THEME", "topic_keyword", ["merge", "strategy"]]],
  );
  assert.equal(result.supersededPoliciesFiltered, true);
  const topicQueries = calls.filter((call) => (call.args as Record<string, unknown>).search !== undefined);
  assert.equal(topicQueries.length, 20);
  for (const query of topicQueries) {
    const filters = query.args as Record<string, unknown>;
    assert.ok(filters.state === "in_effect" || filters.state === "superseded");
    assert.equal(filters.limit, 20);
    assert.equal(filters.withBody, false);
  }
});

test("empty review diff returns before projection reads", () => {
  const { projection, calls } = fixture(),
    reviewProjection = { ...projection, readCut: () => assert.fail("empty diff must not read the projection cut") };
  for (const changedPaths of [[], ["../outside.ts", "C:\\outside.ts"]]) {
    const result = selectReviewTraceContext({ projection: reviewProjection, changedPaths });
    assert.deepEqual(result.paths, []);
    assert.deepEqual(result.reads, []);
    assert.equal(result.projectionCut, null);
    assert.deepEqual(result.standingPolicies, []);
  }
  assert.equal(calls.length, 0);
});

test("review with a disabled Decision section performs no Decision reads", () => {
  const { projection, calls } = fixture(),
    result = selectReviewTraceContext({ projection, changedPaths: [PATH], maxDecisions: 0 });

  assert.deepEqual(result.decisions, []);
  assert.deepEqual(result.standingPolicies, []);
  assert.equal(result.supersededPoliciesFiltered, false);
  assert.ok(calls.some((call) => call.method === "searchFacts"));
  assert.ok(calls.every((call) => call.method !== "listDecisions"));
});

test("trace and review trace pass withRelations: false on every listDecisions call with identical output", () => {
  const withRelationsRow = {
      ...decision("dec_MOD_REL", "in_effect", ["packages/daemon/src"], "Never bypass canonical writes."),
      decisionClass: "standing_policy" as const,
      materializationState: "materialized" as const,
      relations: [
        {
          relation_id: "rel_1",
          source: "decision/dec_MOD_REL",
          target: "task/task_00000000000000000000000001",
          type: "derives",
          direction: "directed",
          strength: "strong",
          origin: "declared",
          rationale: "unused by trace",
          state: "active",
        },
      ],
    },
    { materializationState: _materializationState, ...withoutRelationsBase } = withRelationsRow,
    withoutRelationsRow = { ...withoutRelationsBase, relations: [] };

  const runWith = (respectFlag: boolean) => {
    const { projection, calls } = fixture();
    const wrapped = {
      ...projection,
      listDecisions: (filters: Record<string, unknown>) => {
        calls.push({ method: "listDecisions", args: filters });
        const row = respectFlag && filters.withRelations === false ? withoutRelationsRow : withRelationsRow;
        return { ...cut(), decisions: filters.state === "in_effect" ? [row] : [] };
      },
    } as unknown as TraceProjection;
    const gitHistory = port().gitHistory;
    const fileTrace = traceFileCausalHistory({ projection: wrapped, path: PATH, gitHistory });
    const passive = selectPassiveTraceContext({
      projection: wrapped,
      planBody: `Edit \`${PATH}\`.`,
      gitHistory,
      excludeDecisionIds: [],
      excludeFactRefs: [],
      maxDecisions: 2,
      maxFacts: 3,
    });
    const review = selectReviewTraceContext({ projection: wrapped, changedPaths: [PATH] });
    const listCalls = calls.filter((call) => call.method === "listDecisions");
    assert.ok(listCalls.length >= 4);
    for (const call of listCalls) {
      assert.equal((call.args as Record<string, unknown>).withRelations, false);
      assert.equal((call.args as Record<string, unknown>).withBody, false);
    }
    const cutSummary = (reads: readonly { status: string; watermark: number; sourceRevision: number }[]) =>
      reads.map(({ status, watermark, sourceRevision }) => ({ status, watermark, sourceRevision }));
    return {
      fileTrace,
      passive: passive === null ? null : { ...passive, reads: cutSummary(passive.reads) },
      review: { ...review, reads: cutSummary(review.reads) },
    };
  };

  assert.deepEqual(runWith(true), runWith(false));
});
