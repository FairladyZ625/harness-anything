// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cliCapabilities } from "../src/cli/thin-command-help.ts";

const root = path.resolve(import.meta.dirname, "../../..");
const fixturePath = path.join(
  root,
  "packages/preset/assets/software-coding/presets/live-acceptance/samples/live-acceptance-proof/positive.json",
);

test("ha proof render compiles verified captures as a deterministic single-file CLI command", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "ha-proof-render-"));
  try {
    const workspace = path.join(directory, "workspace");
    mkdirSync(path.join(workspace, "artifacts/screenshots"), { recursive: true });
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as { artifacts: Record<string, unknown> };
    writeFileSync(
      path.join(workspace, "artifacts/live-proof-manifest.json"),
      JSON.stringify(fixture.artifacts["artifacts/live-proof-manifest.json"]),
    );
    for (const [artifact, content] of Object.entries(fixture.artifacts))
      if (artifact.endsWith(".svg")) writeFileSync(path.join(workspace, artifact), String(content));
    const command = [
      "--experimental-strip-types",
      path.join(root, "packages/cli/src/index.ts"),
      "proof",
      "render",
      "--manifest",
      "artifacts/live-proof-manifest.json",
      "--json",
    ];
    const run = (): string => execFileSync(process.execPath, command, { cwd: workspace, encoding: "utf8" });
    const first = JSON.parse(run()) as { ok: boolean; output: string };
    const firstHtml = readFileSync(first.output, "utf8");
    const second = JSON.parse(run()) as { ok: boolean; output: string };
    assert.equal(first.ok, true);
    assert.equal(
      createHash("sha256").update(firstHtml).digest("hex"),
      createHash("sha256").update(readFileSync(second.output)).digest("hex"),
    );
    assert.equal((firstHtml.match(/data:image\/svg\+xml;base64,/gu) ?? []).length, 2);
    assert.ok(cliCapabilities.proof?.includes("proof-render"));
    assert.ok(cliCapabilities.proof?.includes("proof-selfcheck"));
  } finally {
    removeTempRepository(directory);
  }
});
