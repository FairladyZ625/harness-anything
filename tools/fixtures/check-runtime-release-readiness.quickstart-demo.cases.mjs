// Consolidated test case bodies from tools/quickstart-demo.test.mjs (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deriveBasePolicyGroups, effectivePolicyGroupScopes } from "@harness-anything/kernel";
import { signInAt, spawnKeycloak } from "../../packages/daemon/test/keycloak.fixtures.ts";
import { removeTempRepository } from "./remove-temp-repository.ts";

export function createQuickstartDemoCases() {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const demoScript = path.join(repoRoot, "scripts/quickstart-demo.mjs");
  const cliEntry = path.join(repoRoot, "packages/cli/src/index.ts");

  let realm;

  async function setup() {
    realm = await spawnKeycloak();
    await realm.control({ op: "account", personId: "quickstart-owner" });
    await realm.control({
      op: "permit",
      personId: "quickstart-owner",
      resource: "quickstart",
      actions: effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"),
    });
  }

  async function teardown() {
    if (realm) await realm.close();
  }

  const case0 = () => {
    withTempRoot((rootDir) => {
      const stdout = execFileSync(process.execPath, [demoScript, "--cli", cliEntry, "--root", rootDir], {
        cwd: repoRoot,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
      const result = JSON.parse(stdout);

      assert.equal(result.ok, true);
      assert.equal(result.schema, "quickstart-demo/v1");
      assert.match(result.taskId, /^task_[0-9a-f]{26}$/u);
      assert.match(result.factRef, /^fact\/F-[0-9A-HJKMNP-TV-Z]{8}$/u);
    });
  };

  const case1 = () => {
    withTempRoot((rootDir) => {
      const result = spawnSync(
        process.execPath,
        [demoScript, "--cli", cliEntry, "--root", rootDir, "--break-step", "fact-record"],
        {
          cwd: repoRoot,
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
        },
      );

      assert.notEqual(result.status, 0);
      const failure = parseLastJsonObject(result.stderr);
      assert.equal(failure.ok, false);
      assert.equal(failure.step, "fact record");
      assert.match(failure.error, /fact record .*exited non-zero/u);
    });
  };

  function withTempRoot(fn) {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-quickstart-test-"));
    try {
      realm.bind(path.join(rootDir, ".daemon-user"));
      signInAt(path.join(rootDir, ".daemon-user"), "quickstart-owner");
      fn(rootDir);
    } finally {
      removeTempRepository(rootDir);
    }
  }

  function parseLastJsonObject(output) {
    const start = output.lastIndexOf("{\n");
    assert.notEqual(start, -1, output);
    return JSON.parse(output.slice(start));
  }

  const case2 = () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-quickstart-signed-out-"));
    try {
      realm.bind(path.join(rootDir, ".daemon-user"));
      const result = spawnSync(process.execPath, [demoScript, "--cli", cliEntry, "--root", rootDir], {
        cwd: repoRoot,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
      assert.notEqual(result.status, 0);
      const failure = parseLastJsonObject(result.stderr);
      assert.equal(failure.step, "Keycloak sign-in");
      assert.match(failure.error, /ha bootstrap.*ha bootstrap --operation login/u);
    } finally {
      removeTempRepository(rootDir);
    }
  };

  return { setup, teardown, case0, case1, case2 };
}
