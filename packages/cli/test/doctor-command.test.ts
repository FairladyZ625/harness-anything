// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { doctorInvocation, extractDoctorCommands, runDoctor } from "../src/cli/thin-command-doctor.ts";
import { detectCliSource, renderDoctorHealth } from "../src/cli/thin-command-doctor-health.ts";
import { emit, main } from "../src/index.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function captureConsole(run: () => Promise<number> | number): Promise<{ exit: number; lines: string[] }> {
  const lines: string[] = [],
    log = console.log,
    error = console.error;
  console.log = (value: unknown) => {
    lines.push(String(value));
  };
  console.error = console.log;
  return Promise.resolve()
    .then(run)
    .then((exit) => ({ exit, lines }))
    .finally(() => {
      console.log = log;
      console.error = error;
    });
}

function fixtureRepo(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(path.join(tmpdir(), "ha-doctor-"));
  for (const [relative, body] of Object.entries(files)) {
    const target = path.join(root, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, body);
  }
  return root;
}

test("doctor extracts ha commands from fences, prompts, and inline code spans only", () => {
  const source = [
    "# Doc",
    "",
    "ha task list in prose is not a command reference.",
    "",
    "```bash",
    "$ ha task list --json",
    "ha task show task_1   # comment suffix",
    "ha settings read && ha task list",
    "npm run build",
    "```",
    "",
    "Run `ha daemon status` or `ha fact list` inline.",
    "An indented",
    "    ha task list",
    "block is not fenced code.",
  ].join("\n");
  const commands = extractDoctorCommands(source);
  assert.deepEqual(
    commands.map(({ line, command }) => ({ line, command })),
    [
      { line: 6, command: "ha task list --json" },
      { line: 7, command: "ha task show task_1   # comment suffix" },
      { line: 8, command: "ha settings read && ha task list" },
      { line: 12, command: "ha daemon status" },
      { line: 12, command: "ha fact list" },
    ],
  );
});

test("doctor reports stale invocations per file:line and accepts the live surface", () => {
  const root = fixtureRepo({
    "harness/context/ops.md": [
      "# Runbook",
      "```bash",
      "ha task list --json",
      "ha runtime run --agent worker-a --task task_1",
      "```",
      "Inspect with `ha status`, check `ha daemon status`.",
    ].join("\n"),
    "AGENTS.md": "Follow `ha task show task_1` for details.\n",
  });
  try {
    const report = runDoctor(root);
    assert.equal(report.checked, 5);
    assert.deepEqual(
      report.findings.map(({ path: file, line, code }) => `${file}:${line}:${code}`),
      ["harness/context/ops.md:4:missing_field", "harness/context/ops.md:6:command_not_found"],
    );
    const reasons = report.findings.map(({ reason }) => reason);
    assert.match(reasons[0] ?? "", /runtime run/u);
    assert.match(reasons[1] ?? "", /command domain/u);
  } finally {
    removeTempRepository(root);
  }
});

test("doctor validates placeholder command paths and skips shell substitutions", () => {
  const root = fixtureRepo({
    "docs-release/guide.md": [
      "```bash",
      "ha init --name <name>",
      "ha agent run $AGENT --task task_1",
      "ha task list",
      "```",
    ].join("\n"),
  });
  try {
    const report = runDoctor(root);
    assert.equal(report.checked, 2);
    assert.deepEqual(report.findings, []);
  } finally {
    removeTempRepository(root);
  }
});

test("doctor scans preset templates and kernel rejection commands", () => {
  const root = fixtureRepo({
    "packages/preset/assets/software-coding/templates/task.plan/en-US.md": [
      "Use `ha relation relate --source-ref decision/<decision-id>/<claim-id> --target-ref fact/F-X --type evidenced-by --rationale <why> --expected-version 0`.",
      "Retired: `ha decision relate <decision-id> --anchor <claim-id> --type evidenced-by --target fact/F-X`.",
    ].join("\n"),
    "packages/kernel/src/domain/task-lifecycle-review-transitions.ts":
      'const hint = "run ha decision relate <decision-id> --anchor <claim-id> --type derives";\n',
  });
  try {
    const report = runDoctor(root);
    assert.equal(report.checked, 3);
    assert.deepEqual(
      report.findings.map(({ path: file, line, code }) => `${file}:${line}:${code}`),
      [
        "packages/kernel/src/domain/task-lifecycle-review-transitions.ts:1:command_not_found",
        "packages/preset/assets/software-coding/templates/task.plan/en-US.md:2:command_not_found",
      ],
    );
  } finally {
    removeTempRepository(root);
  }
});

test("ha doctor defaults to health mode and keeps commands and storage modes explicit", () => {
  const bare = doctorInvocation(["doctor"]),
    health = doctorInvocation(["doctor", "health", "--json", "--root", "/tmp"]),
    commands = doctorInvocation(["doctor", "commands", "--root", "/tmp"]),
    storage = doctorInvocation(["doctor", "storage", "--json", "--root", "/tmp"]);
  assert.ok(bare.ok);
  if (bare.ok) assert.equal(bare.mode, "health");
  assert.ok(health.ok);
  if (health.ok) {
    assert.equal(health.mode, "health");
    assert.equal(health.rootDir, "/tmp");
  }
  assert.ok(commands.ok);
  if (commands.ok) assert.equal(commands.mode, "commands");
  assert.ok(storage.ok);
  if (storage.ok) assert.equal(storage.mode, "storage");
  assert.equal(doctorInvocation(["doctor", "bogus"]).ok, false);
});

test("doctor prefers the native ha.ps1 shim over ha.cmd on Windows", (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows CLI shim names are resolved only on win32");
    return;
  }
  const root = mkdtempSync(path.join(tmpdir(), "ha-cli-source-"));
  try {
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    const ps1 = path.join(bin, "ha.ps1");
    const cmd = path.join(bin, "ha.cmd");
    writeFileSync(ps1, "# shim\n");
    writeFileSync(cmd, "@echo off\r\n");
    const current = ["node", path.join(root, "cli.js")];
    const both = detectCliSource({ PATH: bin }, current);
    assert.equal(both.other, realpathSync(ps1));
    rmSync(ps1);
    const cmdOnly = detectCliSource({ PATH: bin }, current);
    assert.equal(cmdOnly.other, realpathSync(cmd));
  } finally {
    removeTempRepository(root);
  }
});

test("doctor identifies an App entry and preserves another PATH candidate", () => {
  const report = detectCliSource(
    { PATH: "/usr/local/bin:/Users/test/Library/Application Support/Harness Anything/bin" },
    ["node", "/Applications/Harness Anything.app/Contents/Resources/app/packages/cli/dist/cli/src/index.js"],
  );
  assert.equal(report.source, "app");
  assert.equal(report.other, null);
});

test("ha doctor commands exits 0 with the ok line on a clean fixture and 1 with findings", async () => {
  const clean = fixtureRepo({
      "harness/governance/rules.md": "Use `ha task list` and `ha decision list`.\n",
    }),
    stale = fixtureRepo({ "docs-release/old.md": "Run `ha status` first.\n" });
  try {
    const ok = await captureConsole(() => main(["doctor", "commands", "--root", clean]));
    assert.equal(ok.exit, 0);
    assert.deepEqual(ok.lines, ["doctor: ok (2 commands checked)"]);
    const bad = await captureConsole(() => main(["doctor", "commands", "--root", stale]));
    assert.equal(bad.exit, 1);
    assert.match(bad.lines[0] ?? "", /^docs-release\/old\.md:1 — ha status — command_not_found:/u);
    assert.match(bad.lines[1] ?? "", /^doctor: 1 stale command reference\(s\) \(1 commands checked\)$/u);
  } finally {
    removeTempRepository(clean);
    removeTempRepository(stale);
  }
});

test("ha doctor rejects unexpected arguments as a usage failure", async () => {
  const { exit, lines } = await captureConsole(() => main(["doctor", "bogus", "--root", repoRoot]));
  assert.equal(exit, 2);
  assert.match(lines[0] ?? "", /code=invalid_field/u);
  assert.match(lines[0] ?? "", /ha doctor \[commands\|health\|storage\]/u);
});

test("ha doctor smoke-runs against the repository's own authored docs", async () => {
  const { exit, lines } = await captureConsole(() => main(["doctor", "commands", "--root", repoRoot]));
  assert.ok(exit === 0 || exit === 1, `unexpected exit ${exit}`);
  const summary = lines.at(-1) ?? "";
  assert.match(summary, /^doctor: (ok|[0-9]+ stale command reference\(s\)) \([0-9]+ commands checked\)$/u);
  for (const finding of lines.slice(0, -1)) assert.match(finding, /^.+\.md:[0-9]+ — ha .+ — [a-z_]+: .+$/u);
});

for (const json of [false, true]) {
  test(`doctor health preserves failed receipt code and next (json=${json})`, async () => {
    const receipt = {
      schema: "command-receipt/v2",
      ok: false,
      outcome: "op_rejected",
      command: "doctor-health",
      code: "repo_unavailable",
      error: { code: "repo_unavailable", hint: "Center unavailable." },
      next: [{ action: "ha daemon status", reason: "Inspect the center." }],
    };
    const result = await captureConsole(() => renderDoctorHealth(receipt, json, emit));
    assert.equal(result.exit, 1);
    assert.match(result.lines.join("\n"), /repo_unavailable/u);
    assert.match(result.lines.join("\n"), /ha daemon status/u);
  });
  for (const status of ["ok", "warn", "indeterminate", "fail"]) {
    test(`doctor health ${status} exit and rendering (json=${json})`, async () => {
      const result = await captureConsole(() =>
        renderDoctorHealth(
          {
            schema: "doctor-health/v1",
            outcome: "applied",
            ok: true,
            scope: { repoId: "center", note: "center-local" },
            checks: [{ id: "wip-pressure", status, summary: "observed capacity", count: 1, next: "ha task list" }],
          },
          json,
          emit,
        ),
      );
      assert.equal(result.exit, status === "fail" ? 1 : 0);
      assert.match(result.lines.join("\n"), /observed capacity/u);
      if (json) assert.equal(JSON.parse(result.lines[0]!).ok, status !== "fail");
    });
  }
}

test("doctor renders replica cuts and preserves failures in text and JSON", async () => {
  const receipt = {
    outcome: "applied",
    scope: { repoId: "edge" },
    checks: [{ id: "edge-replica", status: "fail", summary: "ECONNREFUSED", count: 2, next: "Retry sync" }],
    currentCut: { revision: 7, headDigest: "local" },
    centerCut: { revision: 9, headDigest: "center" },
    lag: 2,
    lastSuccessAt: "2026-10-07T12:00:00.000Z",
    failureCode: "ECONNREFUSED",
    rebuildCount: 1,
    schemaGeneration: 6,
    authorizationShapeDigest: "owner-digest",
  };
  const text = await captureConsole(() => renderDoctorHealth(receipt, false, () => {}));
  assert.equal(text.exit, 1);
  for (const key of [
    "currentCut",
    "centerCut",
    "lag",
    "lastSuccessAt",
    "failureCode",
    "rebuildCount",
    "schemaGeneration",
    "authorizationShapeDigest",
  ])
    assert.match(text.lines.join("\n"), new RegExp(key));
  const json = await captureConsole(() => renderDoctorHealth(receipt, true, () => {}));
  assert.equal(json.exit, 1);
  assert.deepEqual(JSON.parse(json.lines[0]!).currentCut, receipt.currentCut);
  assert.equal(JSON.parse(json.lines[0]!).ok, false);
});

test("ha doctor storage measures localRoot breakdown in text and JSON without writes", async () => {
  const root = fixtureRepo({
    "harness/harness.yaml": "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    ".harness/store/generations/3/ledger.sqlite": "ledger",
    ".harness/cache/task.sqlite": "cache-bytes",
    ".harness/runtime/dispatches/archive/dispatch_111111111111111111111111.jsonl": "stream",
    ".harness/runtime/retired-dispatches/legacy.jsonl": "unknown",
    ".harness/requests/requests.jsonl": "log-line",
    ".harness/requests/from-deli-ai-lab/note.md": "manual-note-bytes",
  });
  try {
    const jsonRun = await captureConsole(() => main(["doctor", "storage", "--root", root, "--json"]));
    assert.equal(jsonRun.exit, 0);
    const parsed = JSON.parse(jsonRun.lines[0]!);
    assert.equal(parsed.schema, "doctor-storage/v1");
    assert.equal(parsed.byteMetric, "apparent-bytes");
    assert.equal(parsed.ok, true);
    assert.equal(parsed.byClass.authoritative.bytes, 6);
    assert.equal(parsed.byClass.derived.bytes, 11 + 6);
    assert.equal(parsed.byClass.unrecognized.bytes, 7 + 8 + 17);
    const reqHighlight = parsed.highlights.find((item: { path: string }) => item.path === "requests/requests.jsonl*");
    assert.equal(reqHighlight?.bytes, 8);
    assert.equal(reqHighlight?.files, 1);

    const textRun = await captureConsole(() => main(["doctor", "storage", "--root", root]));
    assert.equal(textRun.exit, 0);
    assert.match(textRun.lines.join("\n"), /doctor storage: \.harness/u);
    assert.match(textRun.lines.join("\n"), /\[authoritative\] store/u);
    assert.match(textRun.lines.join("\n"), /\[derived\] cache/u);
    assert.match(textRun.lines.join("\n"), /\[unrecognized\] runtime.*\[mixed:/u);
  } finally {
    removeTempRepository(root);
  }
});

test("doctor reports catalog warnings in text and JSON without changing the health exit code", async () => {
  const receipt = { outcome: "applied", ok: true, checks: [] },
    warning = "Empty intersection. Check model_catalog_json or catalog lag.";
  for (const json of [false, true]) {
    const render = (modelCatalogWarnings: string[]) =>
      captureConsole(() => renderDoctorHealth(receipt, json, emit, { ok: true, modelCatalogWarnings }));
    const result = await render([warning]);
    assert.equal(result.exit, 0);
    assert.match(result.lines.join("\n"), /runtime-model-catalog.*Empty intersection.*model_catalog_json/u);
    assert.doesNotMatch((await render([])).lines.join("\n"), /runtime-model-catalog/u);
  }
});
