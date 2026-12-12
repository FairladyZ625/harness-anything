// harness-test-tier: contract
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { ESLint } from "eslint";

const eslint = new ESLint({ cwd: path.resolve(import.meta.dirname, "../../..") });

test("source overrides reject discarded finally results, including multiline and bare calls", async (t) => {
  const source = `export function run(p, cleanup) {
    void p.finally(cleanup);
    p.then(cleanup)
      .finally(cleanup);
    void p?.finally(cleanup);
    p["finally"](cleanup);
  }`;
  for (const filePath of [
    "packages/authorization/src/keycloak/probe.ts",
    "packages/daemon/src/daemon-host/probe.ts",
    "packages/application/src/commands/probe.ts",
    "packages/cli/src/cli/probe.ts",
    "packages/kernel/src/domain/probe.ts",
    "packages/gui/src/renderer/probe.tsx",
    "packages/gui-fde/src/probe.ts",
    "packages/preset/src/probe.ts",
    "packages/storage/src/probe.ts",
    "packages/dsh-plugin/src/probe.ts",
  ]) {
    const [result] = await eslint.lintText(source, { filePath });
    assert.equal(result.errorCount, 4, JSON.stringify(result.messages));
    for (const message of result.messages) {
      assert.equal(message.ruleId, "no-restricted-syntax", filePath);
      assert.match(message.message, /promise\.then\(cleanup, cleanup\)/u);
    }
  }
  t.diagnostic("ESLint rejected 4 discarded finally forms in each of 10 package source paths");
});

test("finally with an owner or terminal catch and symmetric cleanup are allowed", async () => {
  const [result] = await eslint.lintText(
    `export async function run(p, cleanup, report) {
      void p.then(cleanup, cleanup);
      void p.finally(cleanup).catch(report);
      await p.finally(cleanup);
      return p.finally(cleanup);
    }`,
    { filePath: "packages/daemon/src/probe.ts" },
  );
  assert.deepEqual(result.messages, []);
});
