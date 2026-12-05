// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parseThinCommand } from "../src/cli/thin-command.ts";
import { serializeFleetAction } from "../src/daemon/fleet-payload-serializer.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const command = (rootDir: string, action: Record<string, unknown>) =>
  ({
    rootDir,
    method: "repo.task.run",
    action,
  }) as never;

test("the declaration serializer sends file contents and rejects undeclared JSON fields", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "fleet-payload-serializer-"));
  t.after(() => removeTempRepository(root));
  writeFileSync(
    path.join(root, "proposal.json"),
    JSON.stringify({
      title: "Edge proposal",
      question: "Which writer?",
      riskTier: "low",
      urgency: "medium",
      decisionClass: "ordinary",
      chosen: [],
      rejected: [],
      claims: [],
      unexpected: true,
    }),
  );
  assert.throws(
    () => serializeFleetAction(command(root, { kind: "decision-propose", fromFile: "proposal.json" })),
    (error: unknown) => (error as { readonly code?: string }).code === "invalid_field",
  );
  writeFileSync(
    path.join(root, "proposal.json"),
    JSON.stringify({
      title: "Edge proposal",
      question: 42,
      riskTier: "low",
      urgency: "medium",
      decisionClass: "ordinary",
      chosen: [],
      rejected: [],
      claims: [],
    }),
  );
  assert.throws(
    () => serializeFleetAction(command(root, { kind: "decision-propose", fromFile: "proposal.json" })),
    (error: unknown) => (error as { readonly code?: string }).code === "invalid_field",
  );
  writeFileSync(
    path.join(root, "proposal.json"),
    JSON.stringify({
      title: "Edge proposal",
      question: "Which writer?",
      riskTier: "low",
      urgency: "medium",
      decisionClass: "ordinary",
      chosen: [],
      rejected: [],
      claims: [],
    }),
  );
  writeFileSync(path.join(root, "body.md"), "# Edge proposal\n");
  const action = serializeFleetAction(
    command(root, { kind: "decision-propose", fromFile: "proposal.json", bodyFile: "body.md" }),
  );
  assert.equal(action.body, "# Edge proposal\n");
  assert.equal(Object.hasOwn(action, "fromFile"), false);
  assert.equal(Object.hasOwn(action, "bodyFile"), false);
  assert.throws(
    () =>
      serializeFleetAction(
        command(root, { kind: "decision-propose", fromFile: "proposal.json", body: "inline", bodyFile: "body.md" }),
      ),
    (error: unknown) => (error as { readonly code?: string }).code === "invalid_field",
  );
});

test("a contract-omitted planFile leaves the fleet action and only the plan body crosses", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "fleet-payload-plan-"));
  t.after(() => removeTempRepository(root));
  writeFileSync(path.join(root, "plan.md"), "# Edge plan\n\n## Brief\n\nAuthored on the edge.\n");
  const action = serializeFleetAction(
    command(root, { kind: "task-create", title: "Edge authored plan", planFile: "plan.md" }),
  );
  assert.equal(action.plan, "# Edge plan\n\n## Brief\n\nAuthored on the edge.\n");
  assert.equal(Object.hasOwn(action, "planFile"), false, "the wire must not carry the omitted source path");
});

test("line-list declarations become content arrays and missing packet fields fail closed", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "fleet-payload-lines-"));
  t.after(() => removeTempRepository(root));
  writeFileSync(path.join(root, "ids.txt"), "# local note\nF-0001\n\nF-0002\n");
  const action = serializeFleetAction(command(root, { kind: "fact-archive", idsFile: "ids.txt", reason: "Finished." }));
  assert.deepEqual(action.factIds, ["F-0001", "F-0002"]);
  writeFileSync(path.join(root, "proposal.json"), JSON.stringify({ question: "Missing title" }));
  assert.throws(
    () => serializeFleetAction(command(root, { kind: "decision-propose", fromFile: "proposal.json" })),
    (error: unknown) => (error as { readonly code?: string }).code === "invalid_field",
  );
});

test("ordinary required declarations fail before a Fleet action is emitted", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "fleet-payload-required-"));
  t.after(() => removeTempRepository(root));
  assert.throws(
    () => serializeFleetAction(command(root, { kind: "task-progress-append", taskId: "task-one" })),
    (error: unknown) => (error as { readonly code?: string }).code === "invalid_field",
  );
  assert.throws(
    () => serializeFleetAction(command(root, { kind: "task-start", taskId: "task-one", evil: "x" })),
    (error: unknown) => (error as { readonly code?: string }).code === "invalid_field",
  );
});

test("doc sync task selection serializes using the action taskId field", () => {
  const parsed = parseThinCommand(["doc", "sync", "--submit", "--task", "task-one"], process.cwd());
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(serializeFleetAction(parsed.command), {
    kind: "doc-submit",
    taskId: "task-one",
    pathCoordinate: "workspace",
  });
  assert.throws(
    () => serializeFleetAction(command(process.cwd(), { ...parsed.command.action, pathCoordinate: "authored" })),
    /action\.pathCoordinate does not match its Fleet declaration/u,
  );
});

test(
  "file codecs reject a repository symlink that resolves outside the workspace",
  { skip: process.platform === "win32" ? "requires POSIX file-symbolic-link semantics" : false },
  (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "fleet-payload-symlink-"));
    const outside = mkdtempSync(path.join(tmpdir(), "fleet-payload-outside-"));
    t.after(() => {
      removeTempRepository(root);
      removeTempRepository(outside);
    });
    writeFileSync(
      path.join(outside, "proposal.json"),
      JSON.stringify({
        title: "Edge proposal",
        question: "Which writer?",
        riskTier: "low",
        urgency: "medium",
        decisionClass: "ordinary",
        chosen: [],
        rejected: [],
        claims: [],
      }),
    );
    symlinkSync(path.join(outside, "proposal.json"), path.join(root, "proposal.json"));
    assert.throws(
      () => serializeFleetAction(command(root, { kind: "decision-propose", fromFile: "proposal.json" })),
      (error: unknown) => (error as { readonly code?: string }).code === "invalid_field",
    );
  },
);

test("decision JSON arrays obey the same shape and row bound as center admission", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "fleet-payload-wire-rows-"));
  t.after(() => removeTempRepository(root));
  const base = {
    title: "Edge proposal",
    question: "Which writer?",
    riskTier: "low",
    urgency: "medium",
    decisionClass: "ordinary",
    rejected: [],
    claims: [],
  };

  for (const [label, chosen] of [
    ["nested-array", [[]]],
    ["oversized-list", Array.from({ length: 501 }, () => ({ id: "CH1", text: "Probe choice" }))],
  ] as const) {
    const parsed = parseThinCommand(["decision", "propose", "--json-input", JSON.stringify({ ...base, chosen })], root);
    assert.equal(parsed.ok, true, `${label} remains valid CLI JSON syntax`);
    if (!parsed.ok) continue;
    assert.throws(
      () => serializeFleetAction(parsed.command),
      (error: unknown) => (error as { readonly code?: string }).code === "invalid_field",
      `${label} must be rejected before a Fleet action is emitted`,
    );
  }
});

test("long structured and prose inputs match center wire bounds while undeclared short scalars keep the 512 default", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "fleet-payload-long-inputs-"));
  t.after(() => removeTempRepository(root));

  const chosenItems = [
    { id: "CH1", text: `Edge-to-center contract parity for structured amendments — ${"x".repeat(280)}` },
    { id: "CH2", text: `Unmaterialized baseline resolution on remote-edge doc sync — ${"y".repeat(280)}` },
    { id: "CH3", text: `Single live replica locator for offline retro readers — ${"z".repeat(260)}` },
  ];
  const longSet = `chosen:${JSON.stringify(chosenItems)}`;
  assert.ok(longSet.length > 900);
  const longProse = "Detailed prose exceeding the 512-character default short scalar bound. ".repeat(12);

  writeFileSync(path.join(root, "summary.md"), longProse);
  writeFileSync(
    path.join(root, "decision-review.json"),
    JSON.stringify({
      reviewId: "review-1",
      reviewContentDigest: `sha256:${"a".repeat(64)}`,
      verdict: "approved",
      reason: longProse,
      findings: [],
      evidenceChecked: ["fact/F-0001"],
      reportRef: "task/task-one/artifacts/review.md",
    }),
  );
  writeFileSync(
    path.join(root, "decision-override.json"),
    JSON.stringify({
      reviewContentDigest: `sha256:${"a".repeat(64)}`,
      reviewIds: ["review-1"],
      reason: longProse,
    }),
  );

  for (const argv of [
    ["decision", "amend", "dec_1", "--reason", "Expand CH1-CH3", "--set", longSet],
    ["decision", "amend", "dec_1", "--reason", "Append CH1", "--append", `chosen:${JSON.stringify(chosenItems[0])}`],
    ["decision", "amend", "dec_1", "--reason", "Retitle", "--title", "T".repeat(650)],
    ["decision", "amend", "dec_1", "--reason", "Update body", "--body", longProse],
    ["decision", "claim", "add", "dec_1", "--id", "C1", "--text", longProse],
    ["runtime", "report", "--task", "task-one", "--kind", "milestone", "--summary-file", "summary.md"],
    ["runtime", "report", "--task", "task-one", "--kind", "milestone", "--summary", longProse],
    ["decision", "review", "dec_1", "--from-file", "decision-review.json"],
    ["decision", "override-review", "dec_1", "--from-file", "decision-override.json"],
  ] as const) {
    const parsed = parseThinCommand([...argv], root);
    assert.equal(parsed.ok, true, `${argv.slice(0, 3).join(" ")} must parse`);
    if (!parsed.ok) continue;
    const action = serializeFleetAction(parsed.command);
    assert.equal(typeof action.kind, "string");
  }

  for (const invalidAction of [
    { kind: "decision-amend", decisionId: "d".repeat(513), reason: "Short", sets: ["title:ok"] },
    {
      kind: "decision-review",
      decisionId: "dec_1",
      reviewId: "r".repeat(513),
      reviewContentDigest: `sha256:${"a".repeat(64)}`,
      verdict: "approved",
      reason: "ok",
      findings: [],
      evidenceChecked: ["fact/F-0001"],
      reportRef: "task/task-one/artifacts/review.md",
    },
    {
      kind: "decision-override-review",
      decisionId: "dec_1",
      reviewContentDigest: "r".repeat(513),
      reviewIds: ["review-1"],
      reason: "ok",
    },
    { kind: "task-start", taskId: "task-one", stackOn: "s".repeat(513) },
    {
      kind: "decision-amend",
      decisionId: "dec_1",
      reason: "Oversized set",
      sets: [`chosen:${"x".repeat(64 * 1024 + 1)}`],
    },
  ]) {
    assert.throws(
      () => serializeFleetAction(command(root, invalidAction)),
      (error: unknown) => (error as { readonly code?: string }).code === "invalid_field",
    );
  }
});

test("fact record --supersedes preserves structured rationale across Fleet serialization and rejects incomplete pairs", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "fleet-payload-fact-supersedes-"));
  t.after(() => removeTempRepository(root));
  const parsed = parseThinCommand(
    [
      "fact",
      "record",
      "--task",
      "task-one",
      "--statement",
      "Edge replica lives under viewRoot.",
      "--source",
      "sqlite3 -readonly canonical-view replica",
      "--supersedes",
      "fact/F-2EEFF204",
      "--rationale",
      "Corrects the earlier observation with replica viewRoot.",
    ],
    root,
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const action = serializeFleetAction(parsed.command);
  assert.deepEqual(action.supersedes, {
    factRef: "fact/F-2EEFF204",
    rationale: "Corrects the earlier observation with replica viewRoot.",
  });
  assert.equal(Object.hasOwn(action, "rationale"), false);

  for (const invalidAction of [
    {
      kind: "fact-record",
      statement: "Observed",
      evidenceSource: "test:probe",
      supersedes: { factRef: "fact/F-2EEFF204" },
    },
    {
      kind: "fact-record",
      statement: "Observed",
      evidenceSource: "test:probe",
      supersedes: { factRef: "fact/F-2EEFF204", rationale: "x".repeat(200) },
    },
  ]) {
    assert.throws(
      () => serializeFleetAction(command(root, invalidAction)),
      (error: unknown) => (error as { readonly code?: string }).code === "invalid_field",
      JSON.stringify(invalidAction),
    );
  }
});
