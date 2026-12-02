import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runKbImport } from "../../src/cli-kb-import.ts";

const PROBE_CONTENT = "# G38 KB Import Probe\n\nFixed single-document payload for G38 read cost scaling.\n";

// Prepare the fixed caller-local source outside the measured interval so the probe exercises
// the real `kb-import` composition rather than its missing-source refusal.
export function prepareKbImportProbe(context) {
  const dir = path.join(context.rootDir, ".harness", "g38-kb-import");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "probe.md");
  writeFileSync(file, PROBE_CONTENT, "utf8");
  context.kbImportProbeFile = file;
}

// Exercise the CLI's real `kb-import` composition (local source read, SHA-256 hash,
// view derivation, and kb-put payload assembly) without mutating the read fixture ledger.
export function readKbImportProbe({ rootDir, kbImportProbeFile }) {
  assert.ok(kbImportProbeFile, "prepareKbImportProbe must run before readKbImportProbe");
  return runKbImport(
    {
      file: kbImportProbeFile,
      scope: "local",
      domain: "general",
      aliases: [],
      tags: [],
      json: true,
    },
    async (command) => {
      assert.equal(command.method, "repo.task.run");
      assert.equal(command.action.kind, "kb-put");
      assert.equal(command.action.scope, "local");
      assert.equal(command.action.sourceFilename, "source.md");
      assert.equal(command.action.title, "G38 KB Import Probe");
      return {
        schema: "command-receipt/v2",
        ok: true,
        command: "kb-put",
        outcome: "applied",
        evidence: JSON.stringify({
          bundle: {
            docId: command.action.docId,
            scope: command.action.scope,
            sourceFilename: command.action.sourceFilename,
          },
        }),
      };
    },
    { rootDir, repoId: "g38-read" },
    { cwd: rootDir },
  );
}
