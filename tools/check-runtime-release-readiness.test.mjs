// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const scriptPath = path.resolve(import.meta.dirname, "check-runtime-release-readiness.mjs");

test("runtime release readiness check accepts the expected contract", async () => {
  await withFixtureRepo((root) => {
    writeValidRuntimeReleaseFixture(root);

    const result = runCheck(root);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Runtime release readiness check passed/u);
  });
});

test("runtime release readiness check accepts a daemon that remains private", async () => {
  await withFixtureRepo((root) => {
    writeValidRuntimeReleaseFixture(root);

    const result = runCheck(root);

    assert.equal(result.status, 0, result.stderr);
  });
});

test("runtime release readiness check rejects a public daemon missing metadata", async () => {
  await withFixtureRepo((root) => {
    writeValidRuntimeReleaseFixture(root);
    makeDaemonPublicReady(root);
    const daemon = readJson(root, "packages/daemon/package.json");
    delete daemon.bin;
    writeJson(root, "packages/daemon/package.json", daemon);

    const result = runCheck(root);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /must declare bin harness-anything-daemon/u);
  });
});

test("runtime release readiness check accepts a public daemon with complete metadata", async () => {
  await withFixtureRepo((root) => {
    writeValidRuntimeReleaseFixture(root);
    makeDaemonPublicReady(root);

    const result = runCheck(root);

    assert.equal(result.status, 0, result.stderr);
  });
});

test("runtime release readiness check rejects missing checker script", async () => {
  await withFixtureRepo((root) => {
    writeValidRuntimeReleaseFixture(root, {
      packageMutator: (packageJson) => {
        delete packageJson.scripts["harness:check-runtime-release-readiness"];
      },
    });

    const result = runCheck(root);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /harness:check-runtime-release-readiness/u);
  });
});

test("runtime release readiness check rejects CI drift", async () => {
  await withFixtureRepo((root) => {
    writeValidRuntimeReleaseFixture(root, {
      workflowBody: "name: rewrite-ci\njobs:\n  typecheck:\n    steps:\n      - run: npm run typecheck\n",
    });

    const result = runCheck(root);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /rewrite-ci\.yml/u);
  });
});

test("runtime release readiness check rejects release overclaim docs", async () => {
  await withFixtureRepo((root) => {
    writeValidRuntimeReleaseFixture(root, {
      runtimeDocBody: `${validRuntimeDoc()}\n\nSigned installers are shipped.\n`,
    });

    const result = runCheck(root);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /may overclaim signed installer/u);
  });
});

test("runtime release readiness check scans product-line docs and mixed clauses", async () => {
  await withFixtureRepo((root) => {
    writeValidRuntimeReleaseFixture(root);
    writeFile(
      root,
      "docs-release/other-notes.md",
      "Signed installers remain unshipped, but release feeds are available.\n",
    );

    const result = runCheck(root);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /release feed/u);
  });
});

function runCheck(root) {
  return spawnSync(process.execPath, [scriptPath], {
    cwd: root,
    encoding: "utf8",
  });
}

async function withFixtureRepo(fn) {
  const root = await mkdtemp(path.join(tmpdir(), "ha-runtime-release-"));
  try {
    mkdirSync(path.join(root, "docs-release"), { recursive: true });
    mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function writeValidRuntimeReleaseFixture(root, options = {}) {
  const packageJson = {
    name: "harness-anything",
    version: "0.1.0",
    private: true,
    workspaces: ["packages/*"],
    engines: { node: ">=24" },
    scripts: {
      check:
        "npm run typecheck && npm test && npm run harness:check-runtime-release-readiness && npm run harness:smoke-cli-package",
      "check:pr": "npm run typecheck && npm run harness:check-runtime-release-readiness",
      test: "node tools/run-node-tests.mjs",
      "harness:smoke-cli-package": "node tools/smoke-cli-package.mjs",
      "harness:check-runtime-release-readiness": "node tools/check-runtime-release-readiness.mjs",
    },
  };
  options.packageMutator?.(packageJson);
  writeJson(root, "package.json", packageJson);

  for (const packagePath of [
    "packages/kernel/package.json",
    "packages/application/package.json",
    "packages/daemon/package.json",
    "packages/cli/package.json",
    "packages/gui/package.json",
  ]) {
    const packageJson =
      packagePath === "packages/cli/package.json"
        ? {
            name: "@harness-anything/cli",
            version: "0.1.0",
            publishConfig: { access: "public" },
            repository: { directory: "packages/cli" },
            bin: { "harness-anything": "dist/cli/src/index.js", ha: "dist/cli/src/index.js" },
          }
        : {
            name: packagePath,
            version: "0.0.1",
            private: true,
          };
    writeJson(root, packagePath, packageJson);
  }

  writeFile(root, "README.md", ["# Harness Anything", "The accountability layer for AI agents."].join("\n"));
  writeFile(root, "docs-release/release-posture.md", options.runtimeDocBody ?? validRuntimeDoc());
  writeFile(root, ".github/workflows/rewrite-ci.yml", options.workflowBody ?? validWorkflow());
  writeFile(
    root,
    "packages/cli/src/index.ts",
    "console.log('Harness Anything thin CLI\\nha daemon start --service');\n",
  );
}

function validRuntimeDoc() {
  return [
    "# Runtime Release",
    "Status: macOS Local v1 release candidate.",
    "Node 24 and Node 26 are checked.",
    "Run node packages/cli/src/index.ts --help.",
    "Run npm run check.",
    "Run npm run check:pr.",
    "Run npm run harness:smoke-cli-package.",
    "Run npm run -w @harness-anything/gui build.",
    "signed installers, notarized builds, auto-update, release feeds, and published",
    "  artifacts are not shipped.",
  ].join("\n");
}

function validWorkflow() {
  return [
    "name: rewrite-ci",
    "jobs:",
    "  full-check:",
    "    strategy:",
    "      matrix:",
    "        node-version: [24, 26]",
    "    steps:",
    "      - run: npm run check",
    "  fast-contract:",
    "    steps:",
    "      - run: npm run test:fast",
    "      - run: npm run test:contract",
    "  integration:",
    "    steps:",
    "      - run: npm run test:integration",
    "  boundaries:",
    "    steps:",
    "      - run: npm run harness:check-runtime-release-readiness",
    "  package-policy:",
    "    steps:",
    "      - run: npm run harness:smoke-cli-package",
    "  gui-build:",
    "    steps:",
    "      - run: npm run -w @harness-anything/gui build",
  ].join("\n");
}

function writeJson(root, relativePath, value) {
  writeFile(root, relativePath, JSON.stringify(value, null, 2));
}

function readJson(root, relativePath) {
  return JSON.parse(readFileSync(path.join(root, relativePath), "utf8"));
}

function makeDaemonPublicReady(root) {
  writeJson(root, "packages/daemon/package.json", {
    name: "@harness-anything/daemon",
    version: "0.1.0",
    publishConfig: { access: "public" },
    repository: { directory: "packages/daemon" },
    bin: { "harness-anything-daemon": "dist/index.js" },
  });
}

function writeFile(root, relativePath, body) {
  const absolute = path.join(root, relativePath);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, `${body.trimEnd()}\n`, "utf8");
}

test("runtime release readiness rejects a missing required README scanner input", async () => {
  await withFixtureRepo((root) => {
    writeValidRuntimeReleaseFixture(root);
    renameSync(path.join(root, "README.md"), path.join(root, "escaped-readme.md"));
    const result = runCheck(root);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /README\.md/u);
  });
});

test("runtime release readiness rejects a runtime kind missing continuation and unsupported reason", async () => {
  await withFixtureRepo((root) => {
    writeValidRuntimeReleaseFixture(root);
    writeFile(
      root,
      "packages/daemon/src/runtime-engine/runtime-inventory.ts",
      [
        "export const runtimeKinds = [",
        "  { kindId: 'codex', unsettledTurnContinuation: { maxContinuations: 3, prompt: 'Continue.' } },",
        "  { kindId: 'zcode', unsettledTurnContinuationUnsupportedReason: 'Argv prompt only.' },",
        "  { kindId: 'unverified-kind' },",
        "];",
      ].join("\n"),
    );

    const result = runCheck(root);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /unverified-kind/u);
  });
});
