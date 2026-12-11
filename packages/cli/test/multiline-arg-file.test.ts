// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { materializeCommandFileInputs } from "../src/daemon/fleet-payload-serializer.ts";
import { parseThinCommand } from "../src/cli/thin-command.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const multiline = 'line1\nline2\r\nsay "hello" \'tick\'\n中文\n```js\nconst value = "ok";\n```\n';

test("ha agent run --prompt-file reads multiline UTF-8 and rejects --prompt", () => {
  const root = mkdtempSync(path.join(tmpdir(), "agent-prompt-file-"));
  try {
    writeFileSync(path.join(root, "prompt.md"), multiline, "utf8");
    const parsed = parseThinCommand(["agent", "run", "terra", "--task", "task-1", "--prompt-file", "prompt.md"], root);
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    if (!parsed.ok) return;
    assert.equal(parsed.command.action.promptFile, "prompt.md");
    const materialized = materializeCommandFileInputs(parsed.command);
    assert.equal(materialized.action.prompt, multiline);
    assert.equal(materialized.action.promptFile, undefined);

    const missing = parseThinCommand(
      ["agent", "run", "terra", "--task", "task-1", "--prompt-file", "missing.md"],
      root,
    );
    assert.equal(missing.ok, true, JSON.stringify(missing));
    if (!missing.ok) return;
    assert.throws(
      () => materializeCommandFileInputs(missing.command),
      (error: unknown) =>
        (error as { readonly code?: unknown }).code === "invalid_field" &&
        /--prompt-file could not be resolved/u.test(String((error as Error).message)),
    );

    const both = parseThinCommand(
      ["agent", "run", "terra", "--task", "task-1", "--prompt", "inline", "--prompt-file", "prompt.md"],
      root,
    );
    assert.equal(both.ok, false);
    if (both.ok) return;
    assert.equal(both.code, "invalid_field");
    assert.match(both.nextAction, /mutually exclusive/u);
  } finally {
    removeTempRepository(root);
  }
});

test("ha runtime steer --message-file reads multiline UTF-8, fails closed, and rejects --message and --prompt", () => {
  const root = mkdtempSync(path.join(tmpdir(), "steer-message-file-"));
  try {
    writeFileSync(path.join(root, "message.md"), multiline, "utf8");
    const parsed = parseThinCommand(["runtime", "steer", "runtime_session1", "--message-file", "message.md"], root);
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    if (!parsed.ok) return;
    assert.equal(parsed.command.method, "repo.agentRuntime.steer");
    assert.equal(parsed.command.action.messageFile, "message.md");
    assert.equal(parsed.command.action.prompt, undefined);
    const materialized = materializeCommandFileInputs(parsed.command);
    assert.equal(materialized.action.prompt, multiline);
    assert.equal(materialized.action.messageFile, undefined);

    const missing = parseThinCommand(["runtime", "steer", "runtime_session1", "--message-file", "missing.md"], root);
    assert.equal(missing.ok, true, JSON.stringify(missing));
    if (!missing.ok) return;
    assert.throws(
      () => materializeCommandFileInputs(missing.command),
      (error: unknown) =>
        (error as { readonly code?: unknown }).code === "invalid_field" &&
        /--message-file could not be resolved/u.test(String((error as Error).message)),
    );

    for (const argv of [
      ["runtime", "steer", "runtime_session1", "--message", "inline", "--message-file", "message.md"],
      ["runtime", "steer", "runtime_session1", "--prompt", "inline", "--message-file", "message.md"],
      ["runtime", "steer", "runtime_session1", "--prompt-file", "message.md", "--message-file", "message.md"],
    ]) {
      const conflict = parseThinCommand(argv, root);
      assert.equal(conflict.ok, false, argv.join(" "));
      if (conflict.ok) continue;
      assert.equal(conflict.code, "invalid_field");
      assert.match(conflict.nextAction, /mutually exclusive/u);
    }
  } finally {
    removeTempRepository(root);
  }
});
