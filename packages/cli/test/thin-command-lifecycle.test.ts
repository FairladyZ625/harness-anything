// harness-test-tier: fast
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  parseRuntimeBatchEntry,
  runtimeBatchSpawnPayload,
} from "@harness-anything/daemon/internal/runtime-orchestration";
import { parseDaemonRpcParams } from "@harness-anything/daemon/internal/protocol/daemon-protocol-rpc-validation";
import { firstCliCommand, firstCliCommandIndex, parseThinCommand } from "../src/cli/thin-command.ts";

test("binding health carries the same workspace target as login", () => {
  const login = parseThinCommand(["bootstrap", "--operation", "login"]);
  const health = parseThinCommand(["bootstrap", "--operation", "health"]);
  assert.equal(login.ok, true);
  assert.equal(health.ok, true);
  if (login.ok && health.ok) {
    assert.equal(typeof login.command.action.rootDir, "string");
    assert.equal(health.command.action.rootDir, login.command.action.rootDir);
  }
});

test("runtime cancel carries the administrator reason independently of the unreachable ruling", () => {
  const reason = "Original principal was removed",
    ruling = "The execution node is unreachable",
    parsed = parseThinCommand(["runtime", "cancel", "runtime-1", "--reason", reason, "--ruling", ruling]);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.command.action, { kind: "runtime-cancel", runtimeSessionId: "runtime-1", reason, ruling });
  }
  const rpc = (value: string) =>
    parseDaemonRpcParams("repo.agentRuntime.cancel", {
      repo: { repoId: "repo" },
      payload: { runtimeSessionId: "runtime-1", reason: value, ruling },
    });
  assert.equal(rpc(reason).ok, true);
  assert.equal(rpc("  ").ok, false);
  assert.equal(parseThinCommand(["runtime", "cancel", "runtime-1"]).ok, true);
});

test("task release accepts owner force-takeover only with an audit reason", () => {
  const reason = "The dispatched worker session ended.";
  const release = parseThinCommand(["task", "release", "task-1", "--force-takeover", "--reason", reason]),
    missingReason = parseThinCommand(["task", "release", "task-1", "--force-takeover"]);
  assert.equal(release.ok, true, JSON.stringify(release));
  assert.equal(missingReason.ok, false, "forced release must state an auditable reason");
  if (release.ok)
    assert.deepEqual(release.command.action, {
      kind: "task-release",
      taskId: "task-1",
      reason,
      forceTakeover: true,
    });

  const rpcRelease = parseDaemonRpcParams("repo.task.run", {
    repo: { repoId: "repo" },
    payload: { action: { kind: "task-release", taskId: "task-1", reason, forceTakeover: true } },
  });
  assert.equal(rpcRelease.ok, true, JSON.stringify(rpcRelease));
});

test("round takeover CLI and RPC consume the same rework action fields", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const parsed = parseThinCommand([
    "task",
    "rework",
    "task-1",
    "--takeover",
    "--execution-id",
    "execution-1",
    "--submission-digest",
    digest,
    "--reason",
    "Arrange this round",
    "--agent",
    "replacement",
  ]);
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  if (!parsed.ok) return;
  assert.deepEqual(parsed.command.action, {
    kind: "task-rework",
    commandType: "ReworkTask",
    taskId: "task-1",
    takeover: true,
    executionId: "execution-1",
    submissionDigest: digest,
    reason: "Arrange this round",
    agentId: "replacement",
  });
  assert.equal(
    parseDaemonRpcParams("repo.task.run", { repo: { repoId: "repo" }, payload: { action: parsed.command.action } }).ok,
    true,
  );
});

test("settings CLI and RPC accept role deltas and reject the retired root reviewer input", () => {
  const roles = { defaultWorker: "dev-worker", defaultReviewer: null };
  const command = parseThinCommand(["settings", "update", "--roles", JSON.stringify(roles)]);
  assert.equal(command.ok, true);
  if (command.ok) assert.deepEqual(command.command.action?.roles, roles);
  assert.equal(parseThinCommand(["settings", "update", "--default-reviewer", "legacy"]).ok, false);
  for (const method of ["repo.settings.update", "repo.task.run"] as const) {
    const params = (fields: Record<string, unknown>) => ({
      repo: { repoId: "repo" },
      payload:
        method === "repo.task.run"
          ? { action: { kind: "settings-update", ...fields } }
          : { ...fields, idempotencyKey: "roles-contract" },
    });
    assert.equal(parseDaemonRpcParams(method, params({ roles })).ok, true);
    assert.equal(parseDaemonRpcParams(method, params({ roles, defaultReviewer: "legacy" })).ok, false);
  }
});

test("lifecycle CLI maps explicit selectors and accepts every derivable execution or Review selector", () => {
  const submit = parseThinCommand(["task", "submit", "task-1", "--execution-id", "execution-1"]),
    declare = parseThinCommand([
      "task",
      "declare-executor",
      "task-1",
      "--execution-id",
      "execution-1",
      "--agent",
      "runtime-session:runtime-1",
      "--reason",
      "Recover omitted executor attribution",
    ]),
    review = parseThinCommand([
      "task",
      "review-execution",
      "task-1",
      "--execution-id",
      "execution-1",
      "--review-id",
      "review-1",
      "--from-file",
      "review.json",
    ]),
    respondReview = parseThinCommand([
      "task",
      "respond-review",
      "task-1",
      "--execution-id",
      "execution-1",
      "--from-file",
      "responses.json",
    ]),
    consent = parseThinCommand([
      "task",
      "review-consent",
      "task-1",
      "--execution-id",
      "execution-1",
      "--review-id",
      "review-1",
    ]),
    complete = parseThinCommand([
      "task",
      "complete",
      "task-1",
      "--execution-id",
      "execution-1",
      "--fact-holds",
      "F-ABCDEFGH:The upstream observation remains true after this task.",
    ]);
  for (const parsed of [submit, declare, review, respondReview, consent, complete])
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
  if (submit.ok)
    assert.deepEqual(submit.command.action, {
      kind: "task-submit",
      verb: "submit",
      commandType: "SubmitExecution",
      taskId: "task-1",
      executionId: "execution-1",
    });
  if (declare.ok)
    assert.deepEqual(declare.command.action, {
      kind: "task-declare-executor",
      taskId: "task-1",
      executionId: "execution-1",
      agent: "runtime-session:runtime-1",
      reason: "Recover omitted executor attribution",
    });
  if (review.ok)
    assert.deepEqual(review.command.action, {
      kind: "task-review-execution",
      taskId: "task-1",
      executionId: "execution-1",
      reviewId: "review-1",
      commandType: "RecordReview",
      fromFile: "review.json",
    });
  if (respondReview.ok)
    assert.deepEqual(respondReview.command.action, {
      kind: "task-respond-review",
      taskId: "task-1",
      executionId: "execution-1",
      commandType: "RespondReview",
      fromFile: "responses.json",
    });
  if (consent.ok)
    assert.deepEqual(consent.command.action, {
      kind: "task-review-consent",
      taskId: "task-1",
      executionId: "execution-1",
      reviewId: "review-1",
      commandType: "RecordReviewConsent",
    });
  const derivedConsent = parseThinCommand([
    "task",
    "review-consent",
    "task-1",
    "--execution-id",
    "execution-1",
    "--review-id",
    "review-1",
  ]);
  assert.equal(derivedConsent.ok, true, JSON.stringify(derivedConsent));
  if (derivedConsent.ok)
    assert.deepEqual(derivedConsent.command.action, {
      kind: "task-review-consent",
      taskId: "task-1",
      executionId: "execution-1",
      reviewId: "review-1",
      commandType: "RecordReviewConsent",
    });
  if (complete.ok)
    assert.deepEqual(complete.command.action, {
      kind: "task-complete",
      verb: "complete",
      commandType: "CompleteTask",
      taskId: "task-1",
      executionId: "execution-1",
      factHolds: [
        {
          factRef: "fact/F-ABCDEFGH",
          rationale: "The upstream observation remains true after this task.",
        },
      ],
    });
  const derivedDeclare = parseThinCommand([
      "task",
      "declare-executor",
      "task-1",
      "--reason",
      "Recover omitted executor attribution",
    ]),
    derivedSubmit = parseThinCommand(["task", "submit", "task-1"]),
    derivedReview = parseThinCommand([
      "task",
      "review-execution",
      "task-1",
      "--review-id",
      "review-1",
      "--from-file",
      "review.json",
    ]),
    derivedRespondReview = parseThinCommand([
      "task",
      "respond-review",
      "task-1",
      "--execution-id",
      "execution-1",
      "--json-input",
      '{"responses":[{"reviewId":"review-1","findingId":"F-1","disposition":"adopt","rationale":"fixed"}]}',
    ]),
    inlineReview = parseThinCommand([
      "task",
      "review-execution",
      "task-1",
      "--review-id",
      "review-2",
      "--json-input",
      '{"verdict":"approved","reason":"ok","evidenceChecked":[]}',
    ]),
    derivedPairConsent = parseThinCommand(["task", "review-consent", "task-1"]),
    overrideConsent = parseThinCommand([
      "task",
      "review-consent",
      "task-1",
      "--dispose",
      "review-a",
      "--dispose",
      "review-b",
      "--rationale",
      "owner adjudicated both reports",
    ]),
    derivedComplete = parseThinCommand(["task", "complete", "task-1"]);
  for (const parsed of [
    derivedDeclare,
    derivedSubmit,
    derivedReview,
    derivedRespondReview,
    inlineReview,
    derivedComplete,
  ])
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
  if (derivedDeclare.ok)
    assert.deepEqual(derivedDeclare.command.action, {
      kind: "task-declare-executor",
      taskId: "task-1",
      reason: "Recover omitted executor attribution",
    });
  if (derivedSubmit.ok)
    assert.deepEqual(derivedSubmit.command.action, {
      kind: "task-submit",
      verb: "submit",
      commandType: "SubmitExecution",
      taskId: "task-1",
    });
  if (derivedReview.ok)
    assert.deepEqual(derivedReview.command.action, {
      kind: "task-review-execution",
      taskId: "task-1",
      reviewId: "review-1",
      commandType: "RecordReview",
      fromFile: "review.json",
    });
  if (derivedRespondReview.ok)
    assert.deepEqual(derivedRespondReview.command.action, {
      kind: "task-respond-review",
      taskId: "task-1",
      executionId: "execution-1",
      commandType: "RespondReview",
      jsonInput: '{"responses":[{"reviewId":"review-1","findingId":"F-1","disposition":"adopt","rationale":"fixed"}]}',
    });
  if (inlineReview.ok)
    assert.deepEqual(inlineReview.command.action, {
      kind: "task-review-execution",
      taskId: "task-1",
      reviewId: "review-2",
      commandType: "RecordReview",
      jsonInput: '{"verdict":"approved","reason":"ok","evidenceChecked":[]}',
    });
  // Consent is an explicit signature, never an inference: both ids must be stated on the command
  // line, so an exploratory run cannot write an owner consent. The rejection names the missing flag.
  for (const [label, parsed] of [
    ["no ids", derivedPairConsent],
    ["dispose without ids", overrideConsent],
    ["review id only", parseThinCommand(["task", "review-consent", "task-1", "--review-id", "review-1"])],
    ["execution id only", parseThinCommand(["task", "review-consent", "task-1", "--execution-id", "execution-1"])],
  ] as const) {
    assert.equal(parsed.ok, false, label);
    if (!parsed.ok) assert.equal(parsed.code, "missing_field", label);
  }
  const explicitOverride = parseThinCommand([
    "task",
    "review-consent",
    "task-1",
    "--execution-id",
    "execution-1",
    "--review-id",
    "review-a",
    "--dispose",
    "review-a",
    "--dispose",
    "review-b",
    "--rationale",
    "owner adjudicated both reports",
  ]);
  assert.equal(explicitOverride.ok, true, JSON.stringify(explicitOverride));
  if (explicitOverride.ok)
    assert.deepEqual(explicitOverride.command.action, {
      kind: "task-review-consent",
      taskId: "task-1",
      executionId: "execution-1",
      reviewId: "review-a",
      commandType: "RecordReviewConsent",
      dispose: ["review-a", "review-b"],
      rationale: "owner adjudicated both reports",
    });
  if (derivedComplete.ok)
    assert.deepEqual(derivedComplete.command.action, {
      kind: "task-complete",
      verb: "complete",
      commandType: "CompleteTask",
      taskId: "task-1",
    });
  assert.equal(parseThinCommand(["task", "submit", "task-1", "--execution-id", "execution-1"]).ok, true);
  assert.equal(parseThinCommand(["task", "review-consent", "task-1", "--json-input", "{}"]).ok, false);
  assert.equal(parseThinCommand(["task", "declare-executor", "task-1", "--execution-id", "execution-1"]).ok, false);
  assert.equal(
    parseThinCommand(["task", "review-execution", "task-1", "--execution-id", "execution-1", "--review-id", "review-1"])
      .ok,
    false,
  );
  assert.equal(parseThinCommand(["task", "respond-review", "task-1", "--from-file", "responses.json"]).ok, false);
  assert.equal(
    parseThinCommand(["task", "review-consent", "task-1", "--execution-id", "execution-1", "--review-id", "review-1"])
      .ok,
    true,
  );
  // The retired code/doc pair no longer routes at all: no Action declares it, so the CLI rejects
  // the invocation before any flag is even parsed.
  for (const argv of [
    ["task", "code-doc", "reconcile", "task-1", "--path", "README.md"],
    ["task", "code-doc", "repoint", "task-1", "--record", "code-doc-old", "--reason", "why"],
  ]) {
    const retired = parseThinCommand(argv);
    assert.equal(retired.ok, false, JSON.stringify(argv));
    if (!retired.ok) assert.equal(retired.code, "unsupported_command");
  }
  assert.equal(parseThinCommand(["task", "complete", "task-1", "--execution-id", "execution-1", "--ci"]).ok, false);
  // A leftover --path on complete is an unknown field, not a silently ignored reconcile input.
  const leftoverPath = parseThinCommand(["task", "complete", "task-1", "--path", "README.md"]);
  assert.equal(leftoverPath.ok, false);
  if (!leftoverPath.ok) assert.equal(leftoverPath.code, "unknown_field");
  assert.equal(
    parseThinCommand(["task", "complete", "task-1", "--execution-id", "execution-1", "--commit-sha", "a".repeat(40)])
      .ok,
    false,
  );
});

test("review-execution carries Decision fulfillment checks through the CLI and JSON-RPC", () => {
  const jsonInput = JSON.stringify({
    verdict: "approved",
    reason: "Checked the cut and its Decision clauses.",
    evidenceChecked: ["closeout.md"],
    findings: [],
    decisionChecks: [{ ref: "decision/dec_example/CH1", status: "satisfied" }],
  });
  const review = parseThinCommand([
    "task",
    "review-execution",
    "task-1",
    "--review-id",
    "review-1",
    "--json-input",
    jsonInput,
  ]);
  assert.equal(review.ok, true, JSON.stringify(review));
  if (!review.ok) return;
  assert.equal(review.command.action.jsonInput, jsonInput);
  const rpc = parseDaemonRpcParams("repo.task.run", {
    repo: { repoId: "repo" },
    payload: { action: review.command.action },
  });
  assert.equal(rpc.ok, true, JSON.stringify(rpc));
});

test("task rework requires an owner-provided audit reason", () => {
  const returned = parseThinCommand([
      "task",
      "rework",
      "task-1",
      "--reason",
      "Owner authorizes one more implementation round.",
    ]),
    missingReason = parseThinCommand(["task", "rework", "task-1"]);
  assert.equal(returned.ok, true, JSON.stringify(returned));
  if (returned.ok)
    assert.deepEqual(returned.command.action, {
      kind: "task-rework",
      commandType: "ReworkTask",
      taskId: "task-1",
      reason: "Owner authorizes one more implementation round.",
    });
  assert.equal(missingReason.ok, false, "owner return must require an auditable reason");
});

test("task rework accepts worker identity overrides for its continuation", () => {
  const returned = parseThinCommand([
    "task",
    "rework",
    "task-1",
    "--reason",
    "Continue with the prior worker identity.",
    "--agent",
    "worker-agent",
    "--instance",
    "codex-worker",
    "--model",
    "model-b",
  ]);
  assert.equal(returned.ok, true, JSON.stringify(returned));
  if (returned.ok)
    assert.deepEqual(returned.command.action, {
      kind: "task-rework",
      commandType: "ReworkTask",
      taskId: "task-1",
      reason: "Continue with the prior worker identity.",
      agentId: "worker-agent",
      runtimeInstanceId: "codex-worker",
      model: "model-b",
    });
});

test("the retired adjudicate command no longer routes", () => {
  // dec_E369B8616F50A6208B293997E7 CH5: the manual forward/return commands retired with the
  // automatic review loop; the CLI rejects the verb before any flag is parsed.
  for (const argv of [
    ["task", "adjudicate", "task-1", "--forward", "--reviewer", "specialist", "--note", "why"],
    [
      "task",
      "adjudicate",
      "task-1",
      "--return",
      "--note",
      "Please revise.",
      "--worker-mode",
      "resume",
      "--message",
      "Continue.",
    ],
    ["task", "adjudicate", "task-1", "--return", "--worker-mode", "none", "--note", "Owner fixed it."],
  ]) {
    const retired = parseThinCommand(argv);
    assert.equal(retired.ok, false, JSON.stringify(argv));
    if (!retired.ok) assert.equal(retired.code, "unsupported_command");
  }
});

test("task settle parses to the closed orchestration action", () => {
  const settle = parseThinCommand(["task", "settle", "task-1"]);
  assert.equal(settle.ok, true, JSON.stringify(settle));
  if (settle.ok) assert.deepEqual(settle.command.action, { kind: "task-settle", taskId: "task-1" });
  assert.equal(parseThinCommand(["task", "settle", "task-1", "--execution-id", "execution-1"]).ok, false);
  assert.equal(parseThinCommand(["task", "settle"]).ok, false);
  assert.equal(parseThinCommand(["task", "settle", "task-1", "--amend"]).ok, false);
  assert.equal(parseThinCommand(["task", "settle", "task-1", "--from-file", "x.json"]).ok, false);
});

test("consent accepts only server-derived Review inputs", () => {
  assert.equal(parseThinCommand(["task", "complete", "task-1", "--consent"]).ok, false);
  for (const flag of ["--consent-id", "--from-file", "--json-input"])
    assert.equal(parseThinCommand(["task", "review-consent", "task-1", flag, "obsolete"]).ok, false, flag);
});

test("progress append preserves ordered duplicate evidence in its closed daemon action", () => {
  const parsed = parseThinCommand([
    "task",
    "progress",
    "append",
    "task-1",
    "--text",
    "Exact progress",
    "--evidence",
    "test:reports/result.txt:same",
    "--evidence",
    "test:reports/result.txt:same",
  ]);
  assert.equal(parsed.ok, true);
  if (parsed.ok)
    assert.deepEqual(parsed.command.action, {
      kind: "task-progress-append",
      taskId: "task-1",
      text: "Exact progress",
      evidence: [
        { type: "test", path: "reports/result.txt", summary: "same" },
        { type: "test", path: "reports/result.txt", summary: "same" },
      ],
    });
  const invalidEvidence = parseThinCommand([
    "task",
    "progress",
    "append",
    "task-1",
    "--text",
    "x",
    "--evidence",
    "bad",
  ]);
  assert.equal(invalidEvidence.ok, false);
  if (!invalidEvidence.ok)
    assert.equal(invalidEvidence.nextAction, 'Use --evidence with format <type>:<path>:<summary>. Received "bad".');
  const oldNote = parseThinCommand(["task", "progress", "append", "task-1", "--note=legacy"]),
    oldEvidence = parseThinCommand([
      "task",
      "progress",
      "append",
      "task-1",
      "--text",
      "x",
      "--evidence-source",
      "legacy",
    ]);
  for (const [result, hint] of [
    [oldNote, "--note was removed. Use --text <progress-text>."],
    [oldEvidence, "--evidence-source was removed. Use --evidence <type>:<path>:<summary>."],
  ] as const) {
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, "unknown_field");
      assert.equal(result.nextAction, hint);
    }
  }
  assert.equal(parseThinCommand(["task", "progress", "append", "task-1"]).ok, false);
  const ownerBackfill = parseThinCommand([
    "task",
    "progress",
    "append",
    "task-1",
    "--text",
    "Post-release note",
    "--as-owner",
  ]);
  assert.equal(ownerBackfill.ok, true, JSON.stringify(ownerBackfill));
  if (ownerBackfill.ok) assert.equal(ownerBackfill.command.action.asOwner, true);
});

test("task submit uses closeout and rejects packet inputs", () => {
  assert.equal(parseThinCommand(["task", "submit", "task-1"]).ok, true);
  for (const args of [
    ["--from-file", "submission.json"],
    ["--json-input", "{}"],
  ])
    assert.equal(parseThinCommand(["task", "submit", "task-1", ...args]).ok, false);
  // No lifecycle flag reopens the retired step either: the verb itself is gone.
  const retired = parseThinCommand(["task", "code-doc", "reconcile", "task-1", "--path", "README.md"]);
  assert.equal(retired.ok, false);
  if (!retired.ok) assert.equal(retired.code, "unsupported_command");
});
test("task show accepts the id positionally or as --id and reports flag misuse as unknown_field", () => {
  const positional = parseThinCommand(["task", "show", "task-1"]),
    flagged = parseThinCommand(["task", "show", "--id", "task-1"]);
  assert.equal(positional.ok, true);
  assert.equal(flagged.ok, true, JSON.stringify(flagged));
  if (positional.ok && flagged.ok) {
    assert.deepEqual(positional.command.action, { kind: "task-show", verb: "show", taskId: "task-1" });
    assert.deepEqual(flagged.command.action, positional.command.action);
  }
  const both = parseThinCommand(["task", "show", "task-1", "--id", "task-1"]);
  assert.equal(both.ok, false);
  if (!both.ok) assert.equal(both.code, "duplicate_field");
  const missing = parseThinCommand(["task", "show"]);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, "missing_field");
  const misused = parseThinCommand(["task", "show", "--id", "task-1", "--bogus", "x"]);
  assert.equal(misused.ok, false);
  if (!misused.ok) {
    assert.equal(misused.code, "unknown_field");
    assert.match(misused.nextAction, /ha task show --help/u);
  }
});

// A relative --source names a file in the workspace the caller selected. The daemon resolves file
// paths from the center's own root, so a task worktree (a subdirectory of that root) published a
// path that exists only in the canonical checkout; its own worktree file then read as missing and
// the real refusal (too large) came back as artifact_source_missing. `--root` already names the
// workspace meant, defaulting to cwd, so both bases are the caller's side of the wire.
test("artifact add resolves a relative source against the selected workspace root, not the center root", () => {
  const caller = path.resolve("caller"),
    selected = path.resolve("selected-workspace"),
    absolute = path.resolve("absolute/result.md");
  for (const [source, underCaller, underSelected] of [
    ["tmp/result.md", path.join(caller, "tmp/result.md"), path.join(selected, "tmp/result.md")],
    ["./tmp/result.md", path.join(caller, "tmp/result.md"), path.join(selected, "tmp/result.md")],
    ["../sibling.md", path.resolve(caller, "../sibling.md"), path.resolve(selected, "../sibling.md")],
    [absolute, absolute, absolute],
  ] as const)
    for (const selection of [[], ["--root", selected], ["--repo", "selected-repository"]]) {
      const parsed = parseThinCommand(
        [
          "task",
          "artifact",
          "add",
          "task-1",
          "--source",
          source,
          "--destination",
          "harness/tasks/task-1/artifacts/reports/result.md",
          ...selection,
        ],
        caller,
      );
      assert.equal(parsed.ok, true, `${source}: ${JSON.stringify(parsed)}`);
      if (!parsed.ok) continue;
      const workspaceRoot = selection[0] === "--root" ? selected : caller;
      assert.equal(
        parsed.command.action.source,
        workspaceRoot === caller ? underCaller : underSelected,
        `${source} with ${selection.join(" ") || "no selection"}`,
      );
      assert.equal(parsed.command.rootDir, workspaceRoot, `${source}: the repository selection is unchanged`);
    }
});

// A route decided by scanning the whole argv lets a flag *value* spelling a command name hijack it.
// `daemon` and `gui` are ordinary slugs in this repository, so `--slug daemon` is an
// ordinary invocation that was impossible to express: it reached daemon control and died there.
test("the command token is a position, not an argv membership test", () => {
  for (const [argv, expected] of [
    [["task", "create", "--title", "T", "--slug", "daemon"], "task"],
    [["task", "create", "--title", "T", "--slug", "gui"], "task"],
    [["task", "list", "--search", "daemon"], "task"],
    [["daemon", "status"], "daemon"],
    [["gui"], "gui"],
    [["--json", "daemon", "status"], "daemon"],
    [["--root", "/tmp/x", "daemon", "status"], "daemon"],
    // A global whose value spells a command must not be mistaken for the command itself.
    [["--repo", "daemon", "task", "list"], "task"],
    [["--json"], undefined],
  ] as const)
    assert.equal(firstCliCommand(argv as readonly string[]), expected, JSON.stringify(argv));
  assert.equal(firstCliCommandIndex(["--repo", "daemon", "task", "list"]), 2);
  assert.equal(firstCliCommandIndex(["--json"]), -1);
});

test("a flag value that spells a command still parses as its real command", () => {
  for (const value of ["daemon", "gui"]) {
    const parsed = parseThinCommand(["task", "create", "--title", "Wave", "--slug", value]);
    assert.equal(parsed.ok, true, `--slug ${value}`);
    if (parsed.ok) assert.equal(parsed.command.action.kind, "task-create");
  }
});

test("thin parser converts the sole preset script target into closed typed start params", () => {
  const parsed = parseThinCommand([
    "script",
    "run",
    "preset:user-canary/check",
    "--idempotency-key",
    "once",
    "--task",
    "task-1",
    "--inputs",
    '{"title":"Canary"}',
  ]);
  assert.equal(parsed.ok, true);
  if (parsed.ok)
    assert.deepEqual(parsed.command, {
      rootDir: parsed.command.rootDir,
      json: false,
      id: "preset-run-start",
      method: "repo.preset.run.start",
      action: {
        kind: "preset-run-start",
        presetId: "user-canary",
        entrypoint: "check",
        idempotencyKey: "once",
        taskId: "task-1",
        inputs: { title: "Canary" },
      },
    });
  assert.equal(parseThinCommand(["script", "run", "user-canary/check", "--idempotency-key", "once"]).ok, false);
  assert.equal(
    parseThinCommand(["script", "run", "preset:user-canary/check", "--idempotency-key", "once", "--task-id", "task-1"])
      .ok,
    false,
  );
  assert.equal(
    parseThinCommand(["script", "run", "preset:user-canary/check", "--idempotency-key", "once", "--inputs", "not-json"])
      .ok,
    false,
  );
});

test("init leaves identity defaults for daemon bootstrap and preserves explicit overrides", () => {
  const parsed = parseThinCommand(["init"]);
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.deepEqual(parsed.command.action, { kind: "repo-bootstrap" });
  const overrides = parseThinCommand(["init", "--repo-id", "alpha", "--person-id", "owner", "--display-name", "Owner"]);
  assert.equal(overrides.ok, true);
  if (overrides.ok)
    assert.deepEqual(overrides.command.action, {
      kind: "repo-bootstrap",
      repoId: "alpha",
      personId: "owner",
      displayName: "Owner",
    });
});

test("thin doc commands derive descriptor-only actions from the protocol directory", () => {
  const status = parseThinCommand(["doc", "status"]),
    selectedStatus = parseThinCommand(["doc", "status", "--path", "context/a.md", "--path", "context/b.md"]),
    dryRun = parseThinCommand(["doc", "sync", "--dry-run", "--path", "context/a.md", "--path", "context/b.md"]),
    materialize = parseThinCommand(["doc", "materialize"]),
    selectedMaterialize = parseThinCommand(["doc", "materialize", "--path", "context/a.md"]),
    allMaterialize = parseThinCommand(["doc", "materialize", "--all"]),
    show = parseThinCommand(["doc", "show", "--path", "tasks/task-1/INDEX.md"]),
    retire = parseThinCommand(["doc", "retire", "--path", "context/old.md", "--reason", "superseded scratch"]),
    retireBatch = parseThinCommand([
      "doc",
      "retire",
      "--path",
      "context/old-a.md",
      "--path",
      "context/old-b.md",
      "--reason",
      "superseded scratch",
    ]),
    submit = parseThinCommand(["doc", "sync", "--submit", "--path", "context/a.md", "--path", "context/b.md"]),
    allSubmit = parseThinCommand(["doc", "sync", "--submit", "--all"]),
    taskSubmit = parseThinCommand(["doc", "sync", "--submit", "--task", "task-1"]);
  assert.equal(status.ok, true);
  assert.equal(selectedStatus.ok, true);
  assert.equal(dryRun.ok, true);
  assert.equal(materialize.ok, true);
  assert.equal(selectedMaterialize.ok, true);
  assert.equal(allMaterialize.ok, true);
  assert.equal(show.ok, true);
  assert.equal(retire.ok, true);
  assert.equal(submit.ok, true);
  assert.equal(allSubmit.ok, true);
  assert.equal(taskSubmit.ok, true);
  if (status.ok)
    assert.deepEqual(status.command.action, { kind: "doc-status", paths: [], pathCoordinate: "workspace" });
  if (selectedStatus.ok)
    assert.deepEqual(selectedStatus.command.action, {
      kind: "doc-status",
      pathCoordinate: "workspace",
      paths: ["context/a.md", "context/b.md"],
    });
  if (dryRun.ok)
    assert.deepEqual(dryRun.command.action, {
      kind: "doc-dry-run",
      pathCoordinate: "workspace",
      paths: ["context/a.md", "context/b.md"],
    });
  if (materialize.ok)
    assert.deepEqual(materialize.command.action, { kind: "doc-materialize", paths: [], pathCoordinate: "workspace" });
  if (selectedMaterialize.ok)
    assert.deepEqual(selectedMaterialize.command.action, {
      kind: "doc-materialize",
      pathCoordinate: "workspace",
      paths: ["context/a.md"],
    });
  if (allMaterialize.ok)
    assert.deepEqual(allMaterialize.command.action, {
      kind: "doc-materialize",
      pathCoordinate: "workspace",
      paths: [],
      all: true,
    });
  if (show.ok)
    assert.deepEqual(show.command.action, {
      kind: "doc-show",
      pathCoordinate: "workspace",
      path: "tasks/task-1/INDEX.md",
    });
  const rawShow = parseThinCommand(["doc", "show", "--path", "tasks/task-1/INDEX.md", "--raw"]);
  assert.equal(rawShow.ok, true);
  if (rawShow.ok)
    assert.deepEqual(rawShow.command.action, {
      kind: "doc-show",
      pathCoordinate: "workspace",
      path: "tasks/task-1/INDEX.md",
      raw: true,
    });
  if (retire.ok)
    assert.deepEqual(retire.command.action, {
      kind: "doc-retire",
      pathCoordinate: "workspace",
      paths: ["context/old.md"],
      reason: "superseded scratch",
    });
  assert.equal(retireBatch.ok, true);
  if (retireBatch.ok)
    assert.deepEqual(retireBatch.command.action, {
      kind: "doc-retire",
      pathCoordinate: "workspace",
      paths: ["context/old-a.md", "context/old-b.md"],
      reason: "superseded scratch",
    });
  if (submit.ok) {
    assert.deepEqual(submit.command.action, {
      kind: "doc-submit",
      pathCoordinate: "workspace",
      paths: ["context/a.md", "context/b.md"],
    });
    assert.deepEqual(Object.keys(submit.command.action).sort(), ["kind", "pathCoordinate", "paths"]);
  }
  if (allSubmit.ok)
    assert.deepEqual(allSubmit.command.action, {
      kind: "doc-submit",
      pathCoordinate: "workspace",
      paths: [],
      all: true,
    });
  if (taskSubmit.ok)
    assert.deepEqual(taskSubmit.command.action, {
      kind: "doc-submit",
      pathCoordinate: "workspace",
      taskId: "task-1",
    });
  assert.equal(
    parseThinCommand(["doc", "sync", "--submit", "--task", "task-1", "--path", "tasks/task-1/task_plan.md"]).ok,
    false,
  );
  assert.equal(parseThinCommand(["doc", "sync", "--submit", "--all", "--path", "context/a.md"]).ok, false);
  assert.equal(parseThinCommand(["doc", "sync", "--submit", "--all", "--task", "task-1"]).ok, false);
  assert.equal(parseThinCommand(["doc", "materialize", "--all", "--path", "context/a.md"]).ok, false);
  assert.equal(parseThinCommand(["doc", "sync", "--submit", "--execution-id", "exec-1"]).ok, false);
  assert.equal(parseThinCommand(["doc", "show", "--path", "INDEX.md", "--body", "inline"]).ok, false);
  assert.equal(parseThinCommand(["doc", "retire", "--path", "context/old.md"]).ok, false);
});

test("doc CLI and GUI delivery surfaces do not import store, Git, or semantic compiler code", () => {
  const sources = [
    "../src/cli/thin-command.ts",
    "../../gui/src/renderer/gui-transport.ts",
    "../../daemon/src/daemon-host/protocol/client-rpc.ts",
    "../../gui/src/main/local-composition-root.ts",
  ];
  for (const source of sources)
    assert.doesNotMatch(
      readFileSync(new URL(source, import.meta.url), "utf8"),
      /kernel\/src\/(?:store|domain)|local-version-control|simple-git|semantic-compiler|node:(?:child_process|fs)/u,
      source,
    );
});

test("thin parser exposes daemon-backed workspace bootstrap", () => {
  const parsed = parseThinCommand([
    "init",
    "--repo-id",
    "alpha",
    "--person-id",
    "owner",
    "--display-name",
    "Owner",
    "--name",
    "Alpha Project",
    "--add-npm-scripts",
  ]);
  assert.equal(parsed.ok, true);
  if (parsed.ok)
    assert.deepEqual(parsed.command.action, {
      kind: "repo-bootstrap",
      repoId: "alpha",
      personId: "owner",
      displayName: "Owner",
      name: "Alpha Project",
      addNpmScripts: true,
    });
  const configureOnly = parseThinCommand([
    "init",
    "--repo-id",
    "alpha",
    "--person-id",
    "owner",
    "--display-name",
    "Owner",
    "--configure-only",
  ]);
  assert.equal(configureOnly.ok, true);
  if (configureOnly.ok)
    assert.deepEqual(configureOnly.command.action, {
      kind: "repo-bootstrap",
      repoId: "alpha",
      personId: "owner",
      displayName: "Owner",
      configureOnly: true,
    });
});

test("runtime work commands parse into closed daemon facade actions", () => {
  const run = parseThinCommand([
      "agent",
      "run",
      "fable",
      "--instance",
      "worker",
      "--prompt",
      "Inspect",
      "--cwd",
      "packages/cli",
      "--task",
      "task-1",
      "--no-stream",
    ]),
    taskOnly = parseThinCommand(["agent", "run", "terra", "--task", "task-1", "--cwd", "."]),
    modeled = parseThinCommand(["agent", "run", "terra", "--task", "task-1", "--model", "gpt-5.6-sol"]),
    reviewer = parseThinCommand(["runtime", "run", "worker", "--task", "task-1", "--role", "reviewer"]),
    file = parseThinCommand(["runtime", "run", "worker", "--prompt-file", "prompt.txt"]),
    mission = parseThinCommand(["agent", "run", "terra", "--task", "task-1", "--mission", "api-review"]),
    dryRun = parseThinCommand(["agent", "run", "terra", "--task", "task-1", "--dry-run"]),
    dryRunResume = parseThinCommand([
      "agent",
      "run",
      "terra",
      "--resume-dispatch",
      "dispatch_0123456789abcdef01234567",
      "--dry-run",
    ]),
    dryRunOnExit = parseThinCommand([
      "agent",
      "run",
      "terra",
      "--task",
      "task-1",
      "--detach",
      "--on-exit",
      "./notify.sh",
      "--dry-run",
    ]),
    missionJson = parseThinCommand(["agent", "run", "terra", "--task", "task-1", "--mission", "api-review", "--json"]),
    batch = parseThinCommand(["runtime", "batch", "dispatches.json"]),
    detached = parseThinCommand([
      "runtime",
      "run",
      "worker",
      "--prompt",
      "Inspect",
      "--detach",
      "--on-exit",
      "./notify.sh",
    ]),
    resumed = parseThinCommand([
      "runtime",
      "run",
      "--resume-dispatch",
      "dispatch_0123456789abcdef01234567",
      "--prompt",
      "Continue",
    ]),
    dispatches = parseThinCommand(["task", "dispatches", "task-1"]),
    list = parseThinCommand(["runtime", "status", "--task", "task-1"]),
    show = parseThinCommand(["runtime", "status", "runtime-1"]),
    wait = parseThinCommand(["runtime", "status", "runtime-1", "--wait", "--no-stream"]),
    cancel = parseThinCommand([
      "runtime",
      "cancel",
      "runtime-1",
      "--ruling",
      "Owner abandons the unreachable dispatch.",
    ]);
  const incidentDismiss = parseThinCommand([
      "runtime",
      "incident-dismiss",
      "dispatch_0123456789abcdef01234567",
      "--reason",
      "Owner adjudicated: no resume needed.",
    ]),
    incidentDismissWithoutReason = parseThinCommand([
      "runtime",
      "incident-dismiss",
      "dispatch_0123456789abcdef01234567",
    ]),
    incidentDismissWithoutDispatch = parseThinCommand(["runtime", "incident-dismiss", "--reason", "Missing target"]);
  for (const parsed of [
    run,
    taskOnly,
    modeled,
    mission,
    missionJson,
    dryRun,
    dryRunResume,
    batch,
    detached,
    resumed,
    dispatches,
    list,
    show,
    wait,
    cancel,
    incidentDismiss,
  ])
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(file.ok, false);
  assert.equal(dryRunOnExit.ok, false, "--dry-run cannot pair with --on-exit");
  assert.equal(incidentDismissWithoutReason.ok, false);
  assert.equal(incidentDismissWithoutDispatch.ok, false);
  if (incidentDismiss.ok) {
    assert.equal(incidentDismiss.command.method, "repo.task.run");
    assert.deepEqual(incidentDismiss.command.action, {
      kind: "runtime-incident-dismiss",
      dispatchId: "dispatch_0123456789abcdef01234567",
      reason: "Owner adjudicated: no resume needed.",
    });
  }
  if (dryRun.ok)
    assert.deepEqual(dryRun.command.action, {
      kind: "runtime-run",
      agentId: "terra",
      dryRun: true,
      taskId: "task-1",
      detach: true,
    });
  if (dryRunResume.ok)
    assert.deepEqual(dryRunResume.command.action, {
      kind: "runtime-run",
      agentId: "terra",
      dispatchId: "dispatch_0123456789abcdef01234567",
      taskId: undefined,
      dryRun: true,
      detach: true,
    });
  if (run.ok)
    assert.deepEqual(run.command.action, {
      kind: "runtime-run",
      runtimeInstanceId: "worker",
      agentId: "fable",
      prompt: "Inspect",
      cwd: { scope: "repo-relative", path: "packages/cli" },
      taskId: "task-1",
      noStream: true,
    });
  if (taskOnly.ok)
    assert.deepEqual(taskOnly.command.action, {
      kind: "runtime-run",
      agentId: "terra",
      cwd: { scope: "repo-root" },
      taskId: "task-1",
      detach: true,
    });
  // agent run --model overrides the Agent-declared model for this one dispatch; the spawn payload
  // field is the same `model` the instance filter and runtime run already consume.
  if (modeled.ok)
    assert.deepEqual(modeled.command.action, {
      kind: "runtime-run",
      agentId: "terra",
      model: "gpt-5.6-sol",
      taskId: "task-1",
      detach: true,
    });
  assert.equal(reviewer.ok, false);
  const reviewDispatch = parseThinCommand([
      "task",
      "dispatch-review",
      "task-1",
      "--task",
      "task-2",
      "--agent",
      "closeout-reviewer",
      "--model",
      "review-model",
      "--to",
      "node-reviewer",
    ]),
    reviewDispatchOne = parseThinCommand(["task", "dispatch-review", "task-1", "--execution-id", "exec-1"]),
    reviewDispatchFlagOnly = parseThinCommand([
      "task",
      "dispatch-review",
      "--task",
      "task-1",
      "--task",
      "task-2",
      "--agent",
      "closeout-reviewer",
    ]);
  assert.equal(reviewDispatch.ok, true, JSON.stringify(reviewDispatch));
  assert.equal(reviewDispatchOne.ok, true, JSON.stringify(reviewDispatchOne));
  assert.equal(reviewDispatchFlagOnly.ok, true, JSON.stringify(reviewDispatchFlagOnly));
  if (reviewDispatch.ok)
    assert.deepEqual(reviewDispatch.command.action, {
      kind: "task-dispatch-review",
      taskIds: ["task-1", "task-2"],
      agentId: "closeout-reviewer",
      model: "review-model",
      targetNodeId: "node-reviewer",
    });
  if (reviewDispatchOne.ok)
    assert.deepEqual(reviewDispatchOne.command.action, {
      kind: "task-dispatch-review",
      taskIds: ["task-1"],
      executionId: "exec-1",
    });
  if (reviewDispatchFlagOnly.ok)
    assert.deepEqual(reviewDispatchFlagOnly.command.action, {
      kind: "task-dispatch-review",
      taskIds: ["task-1", "task-2"],
      agentId: "closeout-reviewer",
    });
  if (mission.ok)
    assert.deepEqual(mission.command.action, {
      kind: "runtime-run",
      agentId: "terra",
      missionName: "api-review",
      taskId: "task-1",
      detach: true,
    });
  if (mission.ok && missionJson.ok) {
    assert.equal(missionJson.command.json, true);
    assert.deepEqual(missionJson.command.action, mission.command.action);
  }
  if (batch.ok)
    assert.deepEqual(batch.command.action, {
      kind: "runtime-batch",
      batchFile: "dispatches.json",
    });
  if (detached.ok)
    assert.deepEqual(detached.command.action, {
      kind: "runtime-run",
      runtimeInstanceId: "worker",
      prompt: "Inspect",
      cwd: { scope: "repo-root" },
      taskId: null,
      detach: true,
      onExitCommand: "./notify.sh",
    });
  if (resumed.ok)
    assert.deepEqual(resumed.command.action, {
      kind: "runtime-run",
      dispatchId: "dispatch_0123456789abcdef01234567",
      prompt: "Continue",
    });
  if (dispatches.ok)
    assert.deepEqual(
      { method: dispatches.command.method, action: dispatches.command.action },
      {
        method: "repo.task.dispatches",
        action: { kind: "task-dispatches", taskId: "task-1" },
      },
    );
  if (list.ok)
    assert.deepEqual(
      { method: list.command.method, action: list.command.action },
      {
        method: "repo.agentRuntime.overview",
        action: { kind: "runtime-status", taskId: "task-1" },
      },
    );
  if (show.ok)
    assert.deepEqual(
      { method: show.command.method, action: show.command.action },
      {
        method: "repo.agentRuntime.sessions.read",
        action: { kind: "runtime-status", runtimeSessionId: "runtime-1" },
      },
    );
  if (wait.ok)
    assert.deepEqual(
      { method: wait.command.method, action: wait.command.action },
      {
        method: "repo.agentRuntime.sessions.await",
        action: {
          kind: "runtime-sessions-await",
          runtimeSessionIds: ["runtime-1"],
          noStream: true,
        },
      },
    );
  if (cancel.ok)
    assert.deepEqual(cancel.command.action, {
      kind: "runtime-cancel",
      runtimeSessionId: "runtime-1",
      ruling: "Owner abandons the unreachable dispatch.",
    });
  assert.equal(parseThinCommand(["runtime", "run", "worker"]).ok, false);
  assert.equal(parseThinCommand(["runtime", "batch"]).ok, false);
  assert.equal(parseThinCommand(["runtime", "batch", "dispatches.json", "--detach"]).ok, false);
  assert.deepEqual(parseThinCommand(["runtime", "run", "worker", "--prompt", "Inspect", "--on-exit", "./notify.sh"]), {
    ok: false,
    code: "invalid_field",
    nextAction: "--on-exit requires --detach.",
    json: false,
  });
  assert.deepEqual(
    parseThinCommand([
      "runtime",
      "run",
      "--resume-dispatch",
      "dispatch_0123456789abcdef01234567",
      "--prompt",
      "Continue",
      "--on-exit",
      "./notify.sh",
    ]),
    {
      ok: false,
      code: "invalid_field",
      nextAction: "--on-exit requires --detach.",
      json: false,
    },
  );
  assert.equal(
    parseThinCommand(["runtime", "run", "worker", "--squad", "runtime-squad", "--prompt", "Inspect"]).ok,
    false,
  );
  assert.equal(parseThinCommand(["runtime", "run", "worker", "--prompt", "one", "--prompt-file", "two"]).ok, false);
  assert.equal(
    parseThinCommand(["runtime", "run", "worker", "--task", "task-1", "--prompt", "one", "--prompt-file", "two"]).ok,
    false,
  );
  assert.equal(parseThinCommand(["runtime", "run", "worker", "--to", "terra", "--prompt", "Inspect"]).ok, false);
  assert.deepEqual(
    parseThinCommand([
      "runtime",
      "run",
      "worker",
      "--task",
      "task-1",
      "--mission",
      "api-review",
      "--prompt",
      "Inspect",
    ]),
    {
      ok: false,
      code: "invalid_field",
      nextAction: "--prompt is mutually exclusive with --mission.",
      json: false,
    },
  );
  assert.deepEqual(parseThinCommand(["runtime", "run", "worker", "--mission", "api-review"]), {
    ok: false,
    code: "invalid_field",
    nextAction: "--mission requires --task.",
    json: false,
  });
  assert.equal(parseThinCommand(["runtime", "status", "runtime-1", "--task", "task-1"]).ok, false);
  const taskWait = parseThinCommand(["runtime", "status", "--task", "task-1", "--wait", "--no-stream"]);
  assert.equal(taskWait.ok, true);
  if (taskWait.ok)
    assert.deepEqual(
      { method: taskWait.command.method, action: taskWait.command.action },
      {
        method: "repo.agentRuntime.sessions.await",
        action: {
          kind: "runtime-sessions-await",
          taskIds: ["task-1"],
          noStream: true,
        },
      },
    );
  const multiWait = parseThinCommand(["runtime", "status", "runtime-1", "runtime-2", "--wait", "--all"]);
  assert.equal(multiWait.ok, true, JSON.stringify(multiWait));
  if (multiWait.ok)
    assert.deepEqual(
      { method: multiWait.command.method, action: multiWait.command.action },
      {
        method: "repo.agentRuntime.sessions.await",
        action: {
          kind: "runtime-sessions-await",
          runtimeSessionIds: ["runtime-1", "runtime-2"],
          mode: "all",
        },
      },
    );
  const multiTaskWait = parseThinCommand(["runtime", "status", "--task", "task-1", "--task", "task-2", "--wait"]);
  assert.equal(multiTaskWait.ok, true, JSON.stringify(multiTaskWait));
  if (multiTaskWait.ok)
    assert.deepEqual(multiTaskWait.command.action, {
      kind: "runtime-sessions-await",
      taskIds: ["task-1", "task-2"],
    });
  for (const argv of [
    ["runtime", "status", "runtime-1", "runtime-2"],
    ["runtime", "status", "--task", "task-1", "--task", "task-2"],
    ["runtime", "status", "runtime-1", "--all"],
    ["runtime", "status", "runtime-1", "--wait", "--task", "task-1"],
  ])
    assert.equal(parseThinCommand(argv).ok, false, argv.join(" "));
  assert.deepEqual(parseThinCommand(["runtime", "status", "--wait"]), {
    ok: false,
    code: "invalid_field",
    nextAction: "Use --wait with a runtime session id or --task <task-id>.",
    json: false,
  });
  const noStream = parseThinCommand(["runtime", "status", "runtime-1", "--no-stream"]);
  assert.equal(noStream.ok, true, JSON.stringify(noStream));
  if (noStream.ok)
    assert.deepEqual(noStream.command.action, {
      kind: "runtime-status",
      runtimeSessionId: "runtime-1",
      noStream: true,
    });
  const taskNoStream = parseThinCommand(["runtime", "status", "--task", "task-1", "--no-stream"]);
  assert.equal(taskNoStream.ok, true, JSON.stringify(taskNoStream));
  if (taskNoStream.ok)
    assert.deepEqual(taskNoStream.command.action, {
      kind: "runtime-status",
      taskId: "task-1",
      noStream: true,
    });
  assert.equal(parseThinCommand(["runtime", "wait", "runtime-1"]).ok, false);
});

test("runtime batch uses the same prompt, mission, and task input union as runtime run", () => {
  assert.deepEqual(parseRuntimeBatchEntry({ instance: "worker", task: "task-1" }, 0), {
    instance: "worker",
    task: "task-1",
  });
  assert.deepEqual(parseRuntimeBatchEntry({ instance: "worker", task: "task-1", mission: "api-review" }, 0), {
    instance: "worker",
    mission: "api-review",
    task: "task-1",
  });
  const fast = parseRuntimeBatchEntry({ instance: "codex-fast", prompt: "inspect", fast: true }, 0);
  assert.equal(fast.fast, true);
  assert.equal(runtimeBatchSpawnPayload(fast, "test-key").fast, true);
  assert.throws(
    () => parseRuntimeBatchEntry({ instance: "worker", prompt: "inspect", fast: "yes" }, 0),
    /field fast must be a boolean/u,
  );
  assert.throws(
    () => parseRuntimeBatchEntry({ instance: "worker", prompt: "one", mission: "two", task: "task-1" }, 0),
    /cannot combine prompt and mission/u,
  );
  assert.throws(() => parseRuntimeBatchEntry({ instance: "worker" }, 0), /requires prompt, mission, or task/u);
});

test("thin parser rejects retired caller-supplied gate receipts", () => {
  const parsed = parseThinCommand([
    "task",
    "complete",
    "task-1",
    "--execution-id",
    "exec-1",
    "--gate-receipt",
    "missing-separator",
  ]);
  assert.deepEqual(parsed, {
    ok: false,
    code: "unknown_field",
    nextAction: "Unknown option --gate-receipt. Run ha task complete --help.",
    json: false,
  });
});

test("task create rejects the retired legacy flag and still accepts a title", () => {
  assert.equal(parseThinCommand(["task", "create", "--from-legacy", "legacy-1"]).ok, false);
  assert.equal(parseThinCommand(["task", "create", "--title", "New task", "--from-legacy", "legacy-1"]).ok, false);
  assert.equal(parseThinCommand(["task", "create", "--title", "New task"]).ok, true);
});

test("task attest assembles approve and override into the closed task-attest action", () => {
  const override = parseThinCommand([
      "task",
      "attest",
      "task-1",
      "--gate",
      "ci",
      "--result",
      "pass",
      "--mode",
      "override",
      "--rationale",
      "Runner host lost network mid-run",
    ]),
    approve = parseThinCommand(["task", "attest", "task-1", "--gate", "review", "--result", "pass", "--note", "ok"]);
  assert.equal(override.ok, true);
  if (override.ok)
    assert.deepEqual(override.command.action, {
      kind: "task-attest",
      taskId: "task-1",
      gateId: "ci",
      result: "pass",
      mode: "override",
      rationale: "Runner host lost network mid-run",
    });
  if (approve.ok)
    assert.deepEqual(approve.command.action, {
      kind: "task-attest",
      taskId: "task-1",
      gateId: "review",
      result: "pass",
      note: "ok",
    });
  assert.equal(
    parseThinCommand(["task", "attest", "task-1", "--gate", "ci", "--result", "pass", "--mode", "waive"]).ok,
    false,
  );
  assert.equal(
    parseThinCommand(["task", "attest", "task-1", "--gate", "ci", "--result", "pass", "--executor", "x"]).ok,
    false,
  );
});

test("task assign states the whole person/node/team choice when the group rule is violated", () => {
  // Two targets at once and no target at all violate the same exactly-one-of group; the remedy
  // must name every alternative, not just the first declared flag.
  for (const argv of [
    ["task", "assign", "task-1", "--expected-version", "5", "--person", "person-1", "--node", "node-1"],
    ["task", "assign", "task-1", "--expected-version", "5"],
  ] as const) {
    const parsed = parseThinCommand([...argv]);
    assert.equal(parsed.ok, false, JSON.stringify(parsed));
    if (!parsed.ok) {
      assert.equal(parsed.code, "invalid_field");
      assert.equal(
        parsed.nextAction,
        "Use exactly one of --person, --node, --team. Run ha task assign --help for accepted inputs.",
      );
    }
  }
  const assigned = parseThinCommand(["task", "assign", "task-1", "--expected-version", "5", "--node", "node-1"]);
  assert.equal(assigned.ok, true, JSON.stringify(assigned));
  if (assigned.ok)
    assert.deepEqual(assigned.command.action, {
      kind: "task-assign",
      taskId: "task-1",
      expectedVersion: 5,
      nodeId: "node-1",
    });
});

test("doc show accepts bounded version-pinned byte ranges", () => {
  const digest = "a".repeat(64);
  const args = [
    "doc",
    "show",
    "--path",
    "tasks/work/task_plan.md",
    "--raw",
    "--offset",
    "65536",
    "--length",
    "17",
    "--content-sha256",
    digest,
    "--content-revision",
    "42",
  ];
  const parsed = parseThinCommand(args);
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  if (parsed.ok)
    assert.deepEqual(parsed.command.action, {
      kind: "doc-show",
      pathCoordinate: "workspace",
      path: "tasks/work/task_plan.md",
      raw: true,
      offset: 65536,
      length: 17,
      contentSha256: digest,
      contentRevision: 42,
    });
  assert.equal(parseThinCommand(args.slice(0, -2)).ok, false);
  assert.equal(parseThinCommand(["doc", "show", "--path", "x", "--offset", "0", "--length", "65537"]).ok, false);
});
