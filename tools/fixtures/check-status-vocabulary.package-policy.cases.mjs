// Consolidated test case bodies from tools/check-package-policy.test.mjs (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export function createCheckPackagePolicyCases() {
  let case0;
  let case1;
  let case2;
  let case3;
  let case4;
  let case5;
  let case6;
  let case7;
  let case8;
  let case9;
  let case10;

  const scriptPath = path.resolve(import.meta.dirname, "../check-package-policy.mjs");

  case0 = async () => {
    await withFixtureRepo((root) => {
      writeValidFixture(root);
      makeDaemonPublicReady(root);

      const result = runCheck(root);

      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Package policy check passed/u);
    });
  };

  case1 = async () => {
    await withFixtureRepo((root) => {
      writeValidFixture(root);

      const result = runCheck(root);

      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Package policy check passed/u);
    });
  };

  case2 = async () => {
    await withFixtureRepo((root) => {
      writeValidFixture(root);
      writeJson(root, "packages/dsh-plugin/package.json", {
        name: "@harness-anything/dsh-plugin",
        version: "0.0.1",
        publishConfig: { access: "public" },
        repository: { directory: "packages/dsh-plugin" },
        engines: { node: ">=24" },
      });

      const result = runCheck(root);

      assert.equal(result.status, 0, result.stderr);
    });
  };

  case3 = async () => {
    await withFixtureRepo((root) => {
      writeValidFixture(root);
      writeJson(root, "packages/dsh-plugin/package.json", {
        name: "@harness-anything/dsh-plugin",
        version: "0.0.1",
        private: true,
        publishConfig: { access: "public" },
      });

      const result = runCheck(root);

      assert.notEqual(result.status, 0);
      assert.match(
        result.stderr,
        /packages\/dsh-plugin\/package\.json must not define publishConfig before the npm publish decision/u,
      );
    });
  };

  case4 = async () => {
    await withFixtureRepo((root) => {
      writeValidFixture(root);
      makeDaemonPublicReady(root);
      const daemon = JSON.parse(readFileSync(path.join(root, "packages/daemon/package.json"), "utf8"));
      daemon.dependencies = { "@harness-anything/authorization": "0.0.1" };
      writeJson(root, "packages/daemon/package.json", daemon);

      const result = runCheck(root);

      assert.notEqual(result.status, 0);
      assert.match(
        result.stderr,
        /public workspace @harness-anything\/daemon declares dependencies\.@harness-anything\/authorization but @harness-anything\/authorization is private/u,
      );
    });
  };

  case5 = async () => {
    await withFixtureRepo((root) => {
      writeValidFixture(root);
      makeGuiPublicReady(root);

      const result = runCheck(root);

      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Package policy check passed/u);
    });
  };

  case6 = async () => {
    await withFixtureRepo((root) => {
      writeValidFixture(root);
      writeJson(root, "packages/gui/package.json", {
        name: "@harness-anything/gui",
        version: "0.0.1",
        repository: { directory: "packages/gui" },
        engines: { node: ">=24" },
      });

      const result = runCheck(root);

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /must define publishConfig\.access public/u);
    });
  };

  case7 = async () => {
    await withFixtureRepo((root) => {
      writeValidFixture(root);
      makeDaemonPublicReady(root);
      const daemon = JSON.parse(readFileSync(path.join(root, "packages/daemon/package.json"), "utf8"));
      delete daemon.bin;
      writeJson(root, "packages/daemon/package.json", daemon);

      const result = runCheck(root);

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /must declare bin harness-anything-daemon/u);
    });
  };

  case8 = async () => {
    await withFixtureRepo((root) => {
      writeValidFixture(root);
      writeJson(root, "packages/kernel/package.json", {
        name: "@harness-anything/kernel",
        version: "0.0.1",
      });

      const result = runCheck(root);

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /must define publishConfig\.access public/u);
    });
  };

  case9 = async () => {
    await withFixtureRepo((root) => {
      writeValidFixture(root);
      writeJson(root, "packages/storage/package.json", {
        name: "@harness-anything/storage",
        version: "0.0.2",
        publishConfig: { access: "public" },
        repository: { directory: "packages/storage" },
        engines: { node: ">=24" },
      });

      const result = runCheck(root);

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /packages\/storage\/package\.json must use version 0\.0\.1 for npm publish/u);
    });
  };

  case10 = async () => {
    await withFixtureRepo((root) => {
      writeValidFixture(root);
      writeFileSync(path.join(root, "packages/cli/.package.json.pack-backup"), "{}");

      const result = runCheck(root);

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /left in package exports rewrite state/u);
    });
  };

  function runCheck(root) {
    return spawnSync(process.execPath, [scriptPath], { cwd: root, encoding: "utf8" });
  }

  async function withFixtureRepo(fn) {
    const root = await mkdtemp(path.join(tmpdir(), "ha-package-policy-"));
    try {
      await fn(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  function writeValidFixture(root) {
    writeJson(root, "package.json", {
      name: "harness-anything",
      version: "0.0.1",
      private: true,
      workspaces: ["packages/*"],
    });
    const packages = new Map([
      ["packages/kernel/package.json", "@harness-anything/kernel"],
      ["packages/storage/package.json", "@harness-anything/storage"],
      ["packages/application/package.json", "@harness-anything/application"],
      ["packages/authorization/package.json", "@harness-anything/authorization"],
      ["packages/dsh-plugin/package.json", "@harness-anything/dsh-plugin"],
      ["packages/daemon/package.json", "@harness-anything/daemon"],
      ["packages/gui/package.json", "@harness-anything/gui"],
    ]);
    for (const [packagePath, name] of packages)
      writeJson(root, packagePath, {
        name,
        version: "0.0.1",
        private: true,
      });
    writeJson(root, "packages/cli/package.json", {
      name: "@harness-anything/cli",
      version: "0.0.1",
      publishConfig: { access: "public" },
      repository: { directory: "packages/cli" },
      engines: { node: ">=24" },
      bin: {
        "harness-anything": "dist/cli/src/index.js",
        ha: "dist/cli/src/index.js",
      },
    });
  }

  function makeDaemonPublicReady(root) {
    writeJson(root, "packages/daemon/package.json", {
      name: "@harness-anything/daemon",
      version: "0.0.1",
      publishConfig: { access: "public" },
      repository: { directory: "packages/daemon" },
      engines: { node: ">=24" },
      bin: { "harness-anything-daemon": "dist/index.js" },
    });
  }

  function makeGuiPublicReady(root) {
    writeJson(root, "packages/gui/package.json", {
      name: "@harness-anything/gui",
      version: "0.0.1",
      publishConfig: { access: "public" },
      repository: { directory: "packages/gui" },
      engines: { node: ">=24" },
    });
  }

  function writeJson(root, relativePath, value) {
    const absolute = path.join(root, relativePath);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  }

  return { case0, case1, case2, case3, case4, case5, case6, case7, case8, case9, case10 };
}
