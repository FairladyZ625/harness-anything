// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test, { after, before, describe } from "node:test";
import { createReleaseInstallationCases } from "./fixtures/check-runtime-release-readiness.release-installation.cases.mjs";
import { createQuickstartDemoCases } from "./fixtures/check-runtime-release-readiness.quickstart-demo.cases.mjs";
import { createOldDataCopyEvidenceCases } from "./fixtures/check-runtime-release-readiness.old-data-copy.cases.mjs";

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

// --- Wave 15 consolidated suites ---
describe("release-installation", () => {
  const cases = createReleaseInstallationCases();
  test("release commands preserve the predecessor across failure, rollback and main updates", cases.meta0, cases.case0);
});

describe("old-data-copy-evidence", () => {
  const cases = createOldDataCopyEvidenceCases();
  test("build SHA uses a plain archive without changing the repository's worktree registry", cases.case0);
  test("pure helpers: receipt parsing strips injections, rss parsing, source derivation, tree-copy flags", cases.case1);
  test("temp cleanup removes only expired, dead-owner ha-oldcopy roots", cases.case2);
  test("timeout abort removes its owned temp root before exiting non-zero", cases.case3);
  test("copy layout: the source harness.yaml decides the local root, not a default literal", cases.case4);
  test("snapshot: the harness clone carries objects and config, not the authored tree", cases.case5);
  test("one command: snapshot, isolated daemon attach, reads, cold rebuild, receipt, cleanup", cases.case6);
  test("one command: medium submission records missing local auth and still cold-rebuilds the copy", cases.case7);
  test("dist plan: a marker that disagrees with HEAD forces a rebuild; a current one is trusted", cases.case8);
  test("SIGTERM/SIGINT mid-copy: temp copy deleted, non-zero exit, no ok receipt", cases.meta0, cases.case9);
  test("empty-ledger copy: raw failure in the receipt, non-zero exit, cleanup still runs", cases.case10);
  test("native copyTree and copyFilesIntoDirectory work without external cp (win32 path)", cases.case11);
  test("snapshot and one-command work when harness/ is a plain edge directory without nested .git", cases.case12);
  test(
    "remote-edge workspace resolves fleet-basebackup/v3 replica store without leaking fleet-edge.json",
    cases.case13,
  );
  test(
    "workspace link isolation detects external Windows worktree junctions and mirrors local workspace links",
    cases.case14,
  );
  test(
    "snapshotRepository writes schema-valid nodeTaskMaterializationPolicy=none without mutating source",
    cases.case15,
  );
  test(
    "temp-root option parsing, cleanupTempRoot boundary guard, and CAS hard-linking in snapshotRepository",
    cases.case16,
  );
  test(
    "fleet-basebackup/v4 pointer validation fails closed on unknown schema, corrupt pointer, mismatch, or missing v3 activation",
    cases.case17,
  );
  test(
    "fleet-basebackup/v4 remote-edge without activation.json and with deferred cold blobs passes full evidence and submit gate, while missing hot blobs fail closed",
    cases.case18,
  );
  test(
    "remote-edge resolveSourceDataRoot and snapshotRepository succeed when fleet-edge.json is unreadable or EPERM-blocked",
    cases.case19,
  );
});

describe("quickstart-demo", () => {
  const cases = createQuickstartDemoCases();
  before(cases.setup);
  after(cases.teardown);
  test("quickstart demo runs daemon init to task to event-backed Fact show", cases.case0);
  test("quickstart demo fails closed when a middle step is deliberately broken", cases.case1);
  test("quickstart without a Keycloak session gives bootstrap guidance before init", cases.case2);
});
