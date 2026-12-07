// harness-test-tier: fast
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  auditAgentTextUsage,
  formatAuditMarkdown,
  inventoryAgentTextTargets,
  runCli,
} from "./audit-agent-text-usage.mjs";

function makeTempDir(t, prefix = "audit-agent-text-") {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeText(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function writeJsonl(filePath, records) {
  writeText(filePath, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
}

function createSyntheticRepo(root, options = {}) {
  if (options.includeRootAgents !== false) {
    writeText(path.join(root, "AGENTS.md"), "# Root Agents\nRule A\n");
  }
  writeText(path.join(root, "harness", "AGENTS.md"), "# Ledger Agents\n");
  writeText(
    path.join(root, "harness", "governance", "standards", "engineering-standard.md"),
    "# Engineering Standard\nDetails...\n",
  );
  writeText(
    path.join(root, "harness", "governance", "standards", "unused-standard.md"),
    "# Unused Standard\nNever opened.\n",
  );
  writeText(path.join(root, "harness", "standards", "repo-governance.md"), "# Repo Governance\n");
  writeText(path.join(root, "harness", "skills", "test-isolation", "SKILL.md"), "# Test Isolation\n");
  writeText(
    path.join(root, "harness", "skills", "test-isolation", "dispatch-isolated-test.mjs"),
    "export const ok = true;\n",
  );
  writeText(path.join(root, "harness", "skills", "never-opened-skill", "SKILL.md"), "# Never Opened\n");
  writeText(path.join(root, "skills", "harness-ceo", "SKILL.md"), "# Harness CEO\n");
}

test("inventoryAgentTextTargets discovers surfaces, byte counts, and missing root AGENTS.md", (t) => {
  const root = makeTempDir(t);
  createSyntheticRepo(root, { includeRootAgents: false });

  const inventory = inventoryAgentTextTargets(root);
  assert.deepEqual(inventory.missingTargets, ["AGENTS.md"]);

  const paths = inventory.entries.map((e) => e.path);
  assert.deepEqual(paths, [
    "harness/AGENTS.md",
    "harness/governance/standards/engineering-standard.md",
    "harness/governance/standards/unused-standard.md",
    "harness/skills/never-opened-skill/SKILL.md",
    "harness/skills/test-isolation/dispatch-isolated-test.mjs",
    "harness/skills/test-isolation/SKILL.md",
    "harness/standards/repo-governance.md",
    "skills/harness-ceo/SKILL.md",
  ]);
  const tiSkill = inventory.entries.find((e) => e.path === "harness/skills/test-isolation/SKILL.md");
  assert.equal(tiSkill.surface, "ledger-skills");
  assert.equal(tiSkill.skillId, "test-isolation");
  assert.equal(tiSkill.isMarkdown, true);
  assert.equal(tiSkill.bytes, Buffer.byteLength("# Test Isolation\n"));
});

test("auditAgentTextUsage parses dispatch streams across agy, codex, claude, and acp with deduplication", (t) => {
  const root = makeTempDir(t, "audit-repo-");
  const transcripts = makeTempDir(t, "audit-logs-");
  createSyntheticRepo(root);

  // 1. AGY dispatch stream: ACTIVE + DONE for same step_index must count once; sealed-skills alias resolves to harness/skills
  writeJsonl(path.join(transcripts, "dispatch_agy.jsonl"), [
    {
      schema: "runtime-dispatch-stream/v1",
      kind: "dispatch",
      dispatchId: "dispatch_agy",
      instanceId: "agy-kty",
      startedAt: "2026-12-01T10:00:00.000Z",
    },
    {
      schema: "runtime-dispatch-stream/v1",
      kind: "provider_binding",
      providerSessionId: "11111111-1111-4111-8111-111111111111",
    },
    {
      schema: "runtime-dispatch-stream/v1",
      kind: "provider_event",
      occurredAt: "2026-12-01T10:00:05.000Z",
      event: {
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: {
            parameters: {
              Path: "E:\\repo\\.worktrees\\task_1\\.harness\\runtime\\sealed-skills\\runtime_1\\test-isolation\\SKILL.md",
            },
          },
        },
      },
    },
    {
      schema: "runtime-dispatch-stream/v1",
      kind: "provider_event",
      occurredAt: "2026-12-01T10:00:06.000Z",
      event: {
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "DONE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: {
            parameters: {
              Path: "E:\\repo\\.worktrees\\task_1\\.harness\\runtime\\sealed-skills\\runtime_1\\test-isolation\\SKILL.md",
            },
          },
        },
      },
    },
  ]);

  // 2. Codex dispatch stream: item.started + item.completed with Get-Content on ledger-files standard
  writeJsonl(path.join(transcripts, "dispatch_codex.jsonl"), [
    {
      schema: "runtime-dispatch-stream/v1",
      kind: "dispatch",
      dispatchId: "dispatch_codex",
      instanceId: "codex-c5",
      startedAt: "2026-12-02T12:00:00.000Z",
    },
    {
      schema: "runtime-dispatch-stream/v1",
      kind: "provider_event",
      occurredAt: "2026-12-02T12:00:02.000Z",
      event: {
        type: "item.started",
        item: {
          id: "item_1",
          type: "command_execution",
          command:
            "pwsh -NoProfile -Command 'Get-Content -Raw .harness/ledger-files/governance/standards/engineering-standard.md'",
        },
      },
    },
    {
      schema: "runtime-dispatch-stream/v1",
      kind: "provider_event",
      occurredAt: "2026-12-02T12:00:03.000Z",
      event: {
        type: "item.completed",
        item: {
          id: "item_1",
          type: "command_execution",
          command:
            "pwsh -NoProfile -Command 'Get-Content -Raw .harness/ledger-files/governance/standards/engineering-standard.md'",
        },
      },
    },
  ]);

  // 3. Claude dispatch stream: Read AGENTS.md + grep reference to repo-governance.md
  writeJsonl(path.join(transcripts, "dispatch_claude.jsonl"), [
    {
      schema: "runtime-dispatch-stream/v1",
      kind: "dispatch",
      dispatchId: "dispatch_claude",
      instanceId: "claude-c5",
      startedAt: "2026-12-03T08:00:00.000Z",
    },
    {
      schema: "runtime-dispatch-stream/v1",
      kind: "provider_event",
      occurredAt: "2026-12-03T08:00:05.000Z",
      event: {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "tool_1", name: "Read", input: { file_path: `${root}/AGENTS.md` } },
            {
              type: "tool_use",
              id: "tool_2",
              name: "Grep",
              input: { path: "harness/standards/repo-governance.md", pattern: "branch" },
            },
          ],
        },
      },
    },
  ]);

  // 4. Grok ACP dispatch stream: tool_call on skills/harness-ceo/SKILL.md
  writeJsonl(path.join(transcripts, "dispatch_grok.jsonl"), [
    {
      schema: "runtime-dispatch-stream/v1",
      kind: "dispatch",
      dispatchId: "dispatch_grok",
      instanceId: "grok-c5",
      startedAt: "2026-12-04T09:00:00.000Z",
    },
    {
      schema: "runtime-dispatch-stream/v1",
      kind: "provider_event",
      occurredAt: "2026-12-04T09:00:05.000Z",
      event: {
        type: "acp.update",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "read_file",
          rawInput: { target_file: `${root}/skills/harness-ceo/SKILL.md` },
        },
      },
    },
  ]);

  const report = auditAgentTextUsage({
    rootDir: root,
    transcriptDirs: [transcripts],
    days: 30,
    now: "2026-12-07T00:00:00.000Z",
  });

  assert.equal(report.transcriptSummary.deduplicatedSessions, 4);
  assert.equal(report.transcriptSummary.rawInWindowFiles, 4);

  const byPath = new Map(report.items.map((i) => [i.path, i]));
  assert.equal(byPath.get("harness/skills/test-isolation/SKILL.md").openCount, 1);
  assert.equal(byPath.get("harness/skills/test-isolation/SKILL.md").openSessionCount, 1);
  assert.deepEqual(byPath.get("harness/skills/test-isolation/SKILL.md").matchedViaAliases, ["sealed-skills"]);

  assert.equal(byPath.get("harness/governance/standards/engineering-standard.md").openCount, 1);
  assert.equal(byPath.get("AGENTS.md").openCount, 1);
  assert.equal(byPath.get("skills/harness-ceo/SKILL.md").openCount, 1);
  assert.equal(byPath.get("harness/standards/repo-governance.md").openCount, 0);
  assert.equal(byPath.get("harness/standards/repo-governance.md").referenceCount, 1);

  assert.ok(report.zeroOpenMarkdownFiles.includes("harness/governance/standards/unused-standard.md"));
  assert.ok(report.zeroOpenMarkdownFiles.includes("harness/skills/never-opened-skill/SKILL.md"));
});

test("auditAgentTextUsage handles native AGY/Claude/Codex logs, cross-source dedup, window cutoff, and malformed lines", (t) => {
  const root = makeTempDir(t, "audit-native-repo-");
  const transcripts = makeTempDir(t, "audit-native-logs-");
  createSyntheticRepo(root);

  // Overlapping AGY brain transcript sharing the same sessionId as a dispatch stream
  const agySession = "22222222-2222-4222-8222-222222222222";
  writeJsonl(path.join(transcripts, "dispatch_overlap.jsonl"), [
    {
      schema: "runtime-dispatch-stream/v1",
      kind: "dispatch",
      dispatchId: "dispatch_ov",
      startedAt: "2026-12-05T01:00:00.000Z",
    },
    { schema: "runtime-dispatch-stream/v1", kind: "provider_binding", providerSessionId: agySession },
    {
      schema: "runtime-dispatch-stream/v1",
      kind: "provider_event",
      occurredAt: "2026-12-05T01:00:10.000Z",
      event: {
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "DONE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { parameters: { Path: `${root}/harness/governance/standards/engineering-standard.md` } },
        },
      },
    },
  ]);
  writeJsonl(path.join(transcripts, "brain", agySession, ".system_generated", "logs", "transcript.jsonl"), [
    {
      type: "PLANNER_RESPONSE",
      step_index: 1,
      created_at: "2026-12-05T01:00:10.000Z",
      tool_calls: [
        {
          name: "read_file",
          args: { Path: `"${root.replaceAll("\\", "\\\\")}/harness/governance/standards/engineering-standard.md"` },
        },
      ],
    },
  ]);

  // Codex native rollout with custom_tool_call exec_command
  writeJsonl(path.join(transcripts, "codex-rollout.jsonl"), [
    {
      timestamp: "2026-12-06T03:00:00.000Z",
      type: "session_meta",
      payload: { id: "33333333-3333-4333-8333-333333333333", timestamp: "2026-12-06T03:00:00.000Z" },
    },
    {
      timestamp: "2026-12-06T03:00:05.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "call_codex_1",
        name: "exec",
        input:
          'const r = await tools.exec_command({cmd: "ha doc show --path harness/standards/repo-governance.md --raw"});',
      },
    },
  ]);

  // Claude native log outside 30-day window (should be excluded by window filter)
  writeJsonl(path.join(transcripts, "claude-old.jsonl"), [
    {
      type: "assistant",
      sessionId: "44444444-4444-4444-8444-444444444444",
      timestamp: "2026-10-01T00:00:00.000Z",
      message: {
        content: [
          {
            type: "tool_use",
            id: "old_1",
            name: "Read",
            input: { file_path: `${root}/harness/governance/standards/unused-standard.md` },
          },
        ],
      },
    },
  ]);

  // Malformed JSONL + unrecognized file
  writeText(
    path.join(transcripts, "broken.jsonl"),
    `${JSON.stringify({ type: "session_meta", payload: { id: "5555" }, timestamp: "2026-12-06T00:00:00.000Z" })}\n{broken json\n`,
  );
  writeText(path.join(transcripts, "other.jsonl"), `${JSON.stringify({ hello: "world" })}\n`);

  const report = auditAgentTextUsage({
    rootDir: root,
    transcriptDirs: [transcripts],
    days: 30,
    now: "2026-12-07T00:00:00.000Z",
  });

  assert.equal(report.transcriptSummary.filesDiscovered, 6);
  assert.equal(report.transcriptSummary.filesOutsideWindow, 1);
  assert.equal(report.transcriptSummary.filesUnrecognizedFormat, 1);
  assert.equal(report.transcriptSummary.malformedLines, 1);
  assert.equal(report.transcriptSummary.rawInWindowFiles, 4);
  assert.equal(report.transcriptSummary.deduplicatedSessions, 3);

  const byPath = new Map(report.items.map((i) => [i.path, i]));
  // Deduped identical timestamp+path event across dispatch_overlap and brain transcript
  assert.equal(byPath.get("harness/governance/standards/engineering-standard.md").openCount, 1);
  assert.equal(byPath.get("harness/governance/standards/engineering-standard.md").openSessionCount, 1);
  assert.equal(byPath.get("harness/standards/repo-governance.md").openCount, 1);
  // Old claude session was outside window, so unused-standard.md remains 0 opens
  assert.equal(byPath.get("harness/governance/standards/unused-standard.md").openCount, 0);
});

test("runCli writes JSON and Markdown outputs cleanly", (t) => {
  const root = makeTempDir(t, "audit-cli-repo-");
  const outDir = makeTempDir(t, "audit-cli-out-");
  createSyntheticRepo(root);

  const outJson = path.join(outDir, "report.json");
  const outMd = path.join(outDir, "report.md");

  let captured = "";
  const code = runCli(
    [
      "--root",
      root,
      "--days",
      "30",
      "--now",
      "2026-12-07T00:00:00.000Z",
      "--out",
      outJson,
      "--markdown",
      outMd,
      "--json",
    ],
    {
      stdout: {
        write: (chunk) => {
          captured += chunk;
        },
      },
    },
  );
  assert.equal(code, 0);
  assert.equal(existsSync(outJson), true);
  assert.equal(existsSync(outMd), true);
  assert.equal(JSON.parse(captured).schema, "agent-text-usage-audit/v1");

  const parsed = JSON.parse(readFileSync(outJson, "utf8"));
  assert.equal(parsed.schema, "agent-text-usage-audit/v1");
  assert.match(formatAuditMarkdown(parsed), /Agent Text Inventory & Transcript Usage Audit/u);
});
