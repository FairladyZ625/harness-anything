// Consolidated test case bodies from tools/gui-e2e/task-rework.integration.test.mjs (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export function createTaskReworkCases() {
  let case0;
  let meta0;

  // This entry makes the GUI catalog scenario callable from the isolated dispatcher.
  meta0 = { timeout: 300000 };
  case0 = (t) => {
    const root = path.resolve(import.meta.dirname, "../..");
    const out = mkdtempSync(path.join(tmpdir(), "gui-rework-shots-"));
    t.after(() => rmSync(out, { recursive: true, force: true }));
    const args = [
      path.join(root, "tools/gui-e2e.mjs"),
      "--lane",
      "isolated",
      "--scenario",
      "task-rework",
      "--shots",
      out,
    ];
    let result;
    try {
      // Xvfb lives only inside this isolated test process, never on the worker's desktop.
      const virtualDisplay = process.platform === "linux" && !process.env.DISPLAY;
      const diagnostics = execFileSync(
        virtualDisplay ? "xvfb-run" : process.execPath,
        virtualDisplay ? ["--auto-servernum", process.execPath, ...args] : args,
        {
          cwd: root,
          env: process.env,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
          timeout: 240000,
        },
      );
      if (diagnostics.trim()) t.diagnostic(diagnostics.trim());
      // The runner persists its authoritative result. Fixture child diagnostics are not
      // a second machine-result protocol to parse.
      const runs = readdirSync(out, { withFileTypes: true }).filter(
        (entry) => entry.isDirectory() && entry.name.startsWith("gui-e2e-"),
      );
      assert.equal(runs.length, 1);
      result = JSON.parse(readFileSync(path.join(out, runs[0].name, "result.json"), "utf8"));
    } finally {
      // Emit only intended screenshots/measurements so the dispatcher's remote stdout can carry
      // review evidence back without exposing profiles, browser storage or fixture credentials.
      const collect = (directory) => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          const file = path.join(directory, entry.name);
          if (entry.isDirectory()) collect(file);
          else if (entry.name.endsWith(".png"))
            t.diagnostic(
              `GUI_REWORK_IMAGE ${JSON.stringify({ name: entry.name, base64: readFileSync(file).toString("base64") })}`,
            );
          else if (entry.name === "task-rework-evidence.json" || entry.name === "window-state.json")
            t.diagnostic(
              `GUI_REWORK_EVIDENCE ${JSON.stringify({ name: entry.name, value: JSON.parse(readFileSync(file, "utf8")) })}`,
            );
        }
      };
      collect(out);
    }
    assert.equal(result.outcome, "healthy", JSON.stringify(result));
    assert.equal(result.scenarios.length, 1);
    assert.equal(result.scenarios[0].id, "task-rework");
  };

  return { case0, meta0 };
}
