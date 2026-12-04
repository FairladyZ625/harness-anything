// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { buildPackageDependencyGraph, computeAffectedPackages, selectTests } from "../test-selection.mjs";

test("G25 maps module-policy production changes to every required tier", () => {
  const result = selectTests(["packages/cli/src/index.ts"]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.required, ["fast", "contract", "integration"]);
  assert.deepEqual(result.paths[0], {
    path: "packages/cli/src/index.ts",
    module: "cli",
    kind: "production",
    tiers: ["fast", "contract", "integration"],
  });
});

test("G26 selects the changed test tier and governance mechanism tiers", () => {
  assert.deepEqual(selectTests(["packages/daemon/test/transport.integration.test.ts"]).required, ["integration"]);
  assert.deepEqual(
    selectTests(["packages/daemon/test/custom-name.test.ts"], { readTestTier: () => "contract" }).required,
    ["contract"],
  );
  const governance = selectTests(["tools/gates/evidence-contract.mjs", "tools/gates/test/evidence-contract.test.mjs"]);
  assert.deepEqual(governance.required, ["fast", "contract"]);
  assert.equal(governance.ok, true);
  assert.deepEqual(governance.paths[0], {
    path: "tools/gates/evidence-contract.mjs",
    module: "tooling",
    kind: "production",
    tiers: ["fast", "contract"],
  });
  assert.match(
    selectTests(["tools/gates/evidence-contract.mjs"]).errors.join("\n"),
    /require a tools\/gates\/test data fixture/u,
  );
  const budgetData = selectTests(["tools/gates/cost-budget.json"]);
  assert.equal(budgetData.ok, true, budgetData.errors.join("\n"));
  assert.deepEqual(budgetData.required, ["fast", "contract"]);
});

test("G25 does not inherit the tooling production label outside its governance predicate", () => {
  const result = selectTests(["tools/check-pr-title.mjs"]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.required, []);
  assert.match(result.proof.join("\n"), /outside G25 \(tooling\/production\)/u);
});

test("G25 treats the merged rewrite-ci workflow as gate wiring: tiers plus a fixture requirement", () => {
  // rebuild-gates.yml merged into rewrite-ci.yml, so the governance-path and
  // mechanism-change predicates follow the workflow file that now carries the gate jobs.
  const wiring = selectTests([".github/workflows/rewrite-ci.yml"]);
  assert.deepEqual(wiring.required, ["fast", "contract"]);
  assert.match(wiring.errors.join("\n"), /require a tools\/gates\/test data fixture/u);

  const withFixture = selectTests([".github/workflows/rewrite-ci.yml", "tools/gates/test/test-selection.test.mjs"]);
  assert.equal(withFixture.ok, true, withFixture.errors.join("\n"));
  assert.deepEqual(withFixture.required, ["fast", "contract"]);
  assert.deepEqual(withFixture.paths[1], {
    path: "tools/gates/test/test-selection.test.mjs",
    module: null,
    kind: "test",
    tiers: ["fast"],
  });
});

test("G25 zero selection is green only with complete non-production proof", () => {
  const result = selectTests(["docs/rebuild.md", ".github/ISSUE_TEMPLATE/bug.yml"]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.required, []);
  assert.equal(result.proof.length, 2);

  const invalid = selectTests(["../outside.ts"]);
  assert.equal(invalid.ok, false);
  assert.match(invalid.errors.join("\n"), /not normalized.*lacks proof/su);
});

test("G25 builds the workspace dependency graph dynamically from tsconfig and package manifests", () => {
  const graph = buildPackageDependencyGraph();
  assert.deepEqual(graph.unknownDependencies, []);
  for (const pkg of [
    "application",
    "authorization",
    "cli",
    "daemon",
    "dsh-plugin",
    "gui",
    "gui-fde",
    "kernel",
    "preset",
    "storage",
  ]) {
    assert.ok(graph.packages.includes(pkg), `missing workspace package: ${pkg}`);
  }
  assert.ok(graph.dependencies.storage.includes("kernel"));
  assert.ok(graph.dependencies.storage.includes("authorization"));
  assert.ok(graph.dependencies.cli.includes("preset"));
  assert.ok(graph.reverseDependencies.daemon.includes("cli"));
  assert.ok(graph.reverseDependencies.daemon.includes("gui"));
  assert.ok(graph.reverseDependencies.daemon.includes("gui-fde"));
  assert.deepEqual(graph.reverseDependencies.cli, []);
  assert.deepEqual(graph.reverseDependencies.gui, []);
  assert.deepEqual(graph.reverseDependencies["gui-fde"], []);
  assert.deepEqual(graph.reverseDependencies["dsh-plugin"], []);
});

test("G25 computes exact leaf, middle, and root closures without losing dependents", () => {
  const graph = buildPackageDependencyGraph();

  for (const [changedPath, expectedPackage] of [
    ["packages/cli/src/index.ts", "cli"],
    ["packages/gui/src/renderer/App.tsx", "gui"],
    ["packages/gui-fde/src/index.ts", "gui-fde"],
    ["packages/dsh-plugin/src/index.ts", "dsh-plugin"],
  ]) {
    const result = selectTests([changedPath]);
    assert.equal(result.ok, true, changedPath);
    assert.equal(result.scope, "packages", changedPath);
    assert.equal(result.fullScope, false, changedPath);
    assert.deepEqual(result.directPackages, [expectedPackage], changedPath);
    assert.deepEqual(result.affectedPackages, [expectedPackage], changedPath);
    assert.deepEqual(result.testPrefixes, [`packages/${expectedPackage}/`], changedPath);
    assert.deepEqual(result.fallbackReasons, [], changedPath);
  }

  const cliDirect = selectTests(["packages/cli/src/index.ts"]);
  assert.deepEqual(cliDirect.affectedPackages, ["cli"]);
  assert.ok(cliDirect.extraTestFiles.includes("packages/daemon/test/agenda.integration.test.ts"));
  assert.ok(cliDirect.extraTestFiles.includes("packages/daemon/test/fleet-transport.contract.test.ts"));
  assert.ok(cliDirect.extraTestFiles.includes("packages/daemon/test/remote-proxy.integration.test.ts"));
  assert.ok(cliDirect.extraTestFilesByTier.integration.includes("packages/daemon/test/agenda.integration.test.ts"));
  assert.ok(cliDirect.extraTestFilesByTier.contract.includes("packages/daemon/test/fleet-transport.contract.test.ts"));
  assert.ok(cliDirect.extraVitestFiles.includes("packages/gui/test/terminal-split-grid.vitest.ts"));

  const storageResult = selectTests(["packages/storage/src/store/task-store.ts"]);
  assert.equal(storageResult.scope, "packages");
  assert.equal(storageResult.fullScope, false);
  assert.deepEqual(storageResult.directPackages, ["storage"]);
  assert.deepEqual(storageResult.affectedPackages, ["cli", "daemon", "gui", "gui-fde", "storage"]);
  assert.ok(storageResult.extraTestFiles.includes("packages/kernel/test/contracts/schedule-event.test.ts"));
  assert.ok(
    storageResult.extraTestFiles.includes(
      "packages/application/test/execution-lifecycle-integrity.integration.test.ts",
    ),
  );
  assert.ok(storageResult.extraTestFiles.includes("packages/preset/test/office-collab-gates.integration.test.ts"));
  assert.ok(
    storageResult.extraTestFilesByTier.contract.includes("packages/kernel/test/contracts/schedule-event.test.ts"),
  );

  const appResult = selectTests(["packages/application/src/commands/index.ts"]);
  assert.equal(appResult.scope, "packages");
  assert.deepEqual(appResult.directPackages, ["application"]);
  assert.deepEqual(appResult.affectedPackages, ["application", "cli", "daemon", "gui", "gui-fde"]);

  const authResult = selectTests(["packages/authorization/src/builtin/index.ts"]);
  assert.deepEqual(authResult.affectedPackages, ["authorization", "cli", "daemon", "gui", "gui-fde", "storage"]);

  const kernelResult = selectTests(["packages/kernel/src/domain/task.ts"]);
  assert.equal(kernelResult.scope, "packages");
  assert.equal(kernelResult.fullScope, false);
  assert.deepEqual(kernelResult.directPackages, ["kernel"]);
  assert.deepEqual(kernelResult.affectedPackages, graph.packages);
});

test("G25 supports package manifests and tsconfigs while keeping package README docs outside G25", () => {
  const cliManifest = selectTests(["packages/cli/package.json"]);
  assert.equal(cliManifest.ok, true);
  assert.deepEqual(cliManifest.required, ["fast", "contract", "integration"]);
  assert.deepEqual(cliManifest.affectedPackages, ["cli"]);

  const kernelManifest = selectTests(["packages/kernel/package.json"]);
  assert.equal(kernelManifest.ok, true);
  assert.deepEqual(kernelManifest.affectedPackages, buildPackageDependencyGraph().packages);

  const cliReadme = selectTests(["packages/cli/README.md"]);
  assert.equal(cliReadme.ok, true);
  assert.equal(cliReadme.scope, "none");
  assert.deepEqual(cliReadme.required, []);
  assert.deepEqual(cliReadme.affectedPackages, []);
});

test("G25 fails closed to full coverage for root config, lockfile, shared runners, helpers, and unknown packages", () => {
  const allPackages = buildPackageDependencyGraph().packages;

  for (const sharedPath of [
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "tsconfig.base.json",
    "tools/run-node-tests.mjs",
    "tools/node-test-runner-lib.mjs",
    "tools/test-tier-manifest.mjs",
    "tools/run-manifest-gates.mjs",
    "tools/run-local-check.mjs",
    "packages/cli/test/helpers.ts",
    "packages/kernel/test/fixtures/input.json",
    "packages/unregistered-pkg/src/index.ts",
  ]) {
    const result = selectTests([sharedPath]);
    assert.equal(result.ok, true, sharedPath);
    assert.equal(result.scope, "full", sharedPath);
    assert.equal(result.fullScope, true, sharedPath);
    assert.deepEqual(result.required, ["fast", "contract", "integration"], sharedPath);
    assert.deepEqual(result.affectedPackages, allPackages, sharedPath);
    assert.deepEqual(result.testPrefixes, [], sharedPath);
    assert.ok(result.fallbackReasons.length > 0, `expected fallbackReason for ${sharedPath}`);
  }

  const mixed = selectTests(["packages/cli/src/index.ts", "tsconfig.json"]);
  assert.equal(mixed.scope, "full");
  assert.equal(mixed.fullScope, true);
  assert.deepEqual(mixed.affectedPackages, allPackages);
  assert.deepEqual(mixed.testPrefixes, []);
});

test("G25 parses JSONC tsconfigs and discovers new workspace packages dynamically without hardcoded lists", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "g25-graph-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (relPath, body) => {
    const abs = path.join(root, relPath);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  };

  write(
    "tsconfig.json",
    `{\n  // root workspace refs\n  "files": [],\n  "references": [{ "path": "./packages/core" }, { "path": "./packages/mid" }, { "path": "./packages/leaf" }]\n}\n`,
  );
  write("packages/core/package.json", JSON.stringify({ name: "@harness-anything/core" }));
  write("packages/core/tsconfig.json", JSON.stringify({ compilerOptions: {} }));
  write(
    "packages/mid/package.json",
    JSON.stringify({ name: "@harness-anything/mid", devDependencies: { "@harness-anything/core": "0.1.0" } }),
  );
  write("packages/mid/tsconfig.json", JSON.stringify({ compilerOptions: {} }));
  write("packages/leaf/package.json", JSON.stringify({ name: "@harness-anything/leaf" }));
  write(
    "packages/leaf/tsconfig.json",
    `{\n  /* project reference only */\n  "references": [{ "path": "./tsconfig.extra.json" }]\n}\n`,
  );
  write("packages/leaf/tsconfig.extra.json", JSON.stringify({ references: [{ path: "../mid" }] }));

  const graph = buildPackageDependencyGraph(root);
  assert.deepEqual(graph.packages, ["core", "leaf", "mid"]);
  assert.deepEqual(computeAffectedPackages(["mid"], graph).packages, ["leaf", "mid"]);
  assert.deepEqual(computeAffectedPackages(["core"], graph).packages, ["core", "leaf", "mid"]);

  const leafOnly = selectTests(["packages/leaf/src/index.ts"], { rootDir: root });
  assert.equal(leafOnly.scope, "packages");
  assert.deepEqual(leafOnly.affectedPackages, ["leaf"]);

  const midChange = selectTests(["packages/mid/src/index.ts"], { rootDir: root });
  assert.deepEqual(midChange.affectedPackages, ["leaf", "mid"]);

  // Unknown @harness-anything/* dependency fails closed.
  write(
    "packages/leaf/package.json",
    JSON.stringify({ name: "@harness-anything/leaf", dependencies: { "@harness-anything/missing": "0.1.0" } }),
  );
  const brokenGraph = buildPackageDependencyGraph(root);
  assert.equal(brokenGraph.unknownDependencies.length, 1);
  const brokenSelection = selectTests(["packages/leaf/src/index.ts"], { packageGraph: brokenGraph });
  assert.equal(brokenSelection.scope, "full");
  assert.equal(brokenSelection.fullScope, true);
  assert.deepEqual(brokenSelection.affectedPackages, ["core", "leaf", "mid"]);
});

test("G25 includes undeclared cross-package test imports, relative source imports, transitive fixtures, and deleted targets", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "g25-cross-imports-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (relPath, body) => {
    const abs = path.join(root, relPath);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  };

  write(
    "tsconfig.json",
    JSON.stringify({
      files: [],
      references: [{ path: "./packages/core" }, { path: "./packages/mid" }, { path: "./packages/leaf" }],
    }),
  );
  write("packages/core/package.json", JSON.stringify({ name: "@harness-anything/core" }));
  write("packages/core/tsconfig.json", JSON.stringify({ compilerOptions: {} }));
  write("packages/core/src/index.ts", "export const coreValue = 1;\n");

  write(
    "packages/mid/package.json",
    JSON.stringify({ name: "@harness-anything/mid", dependencies: { "@harness-anything/core": "0.1.0" } }),
  );
  write("packages/mid/tsconfig.json", JSON.stringify({ compilerOptions: {} }));
  write("packages/mid/src/index.ts", "export const midValue = 2;\n");

  write(
    "packages/leaf/package.json",
    JSON.stringify({
      name: "@harness-anything/leaf",
      exports: { ".": "./src/index.ts", "./internal/helper": "./src/helper.ts" },
      dependencies: { "@harness-anything/mid": "0.1.0" },
    }),
  );
  write("packages/leaf/tsconfig.json", JSON.stringify({ compilerOptions: {} }));
  write("packages/leaf/src/index.ts", "export const leafValue = 3;\n");
  write("packages/leaf/src/helper.ts", "export type LeafHelperType = { ok: boolean };\nexport const leafHelper = 4;\n");

  // Cross-package @harness-anything/leaf import from mid test without manifest dependency
  write(
    "packages/mid/test/uses-leaf.test.ts",
    '// harness-test-tier: fast\nimport { leafValue } from "@harness-anything/leaf";\nexport { leafValue };\n',
  );
  // Shared fixture importing leaf subpath via import type, consumed by core contract test
  write(
    "packages/mid/test/shared.fixture.ts",
    'import type { LeafHelperType } from "@harness-anything/leaf/internal/helper";\nexport type { LeafHelperType };\n',
  );
  write(
    "packages/core/test/via-fixture.contract.test.ts",
    '// harness-test-tier: contract\nimport type { LeafHelperType } from "../../mid/test/shared.fixture.ts";\nexport type { LeafHelperType };\n',
  );
  // Relative cross-package production source import from core integration test
  write(
    "packages/core/test/uses-mid-rel.integration.test.ts",
    '// harness-test-tier: integration\nimport { midValue } from "../../mid/src/index.ts";\nexport { midValue };\n',
  );

  const leafChanged = selectTests(["packages/leaf/src/helper.ts"], { rootDir: root });
  assert.equal(leafChanged.scope, "packages");
  assert.deepEqual(leafChanged.affectedPackages, ["leaf"]);
  assert.deepEqual(leafChanged.extraTestFiles, [
    "packages/core/test/via-fixture.contract.test.ts",
    "packages/mid/test/uses-leaf.test.ts",
  ]);
  assert.deepEqual(leafChanged.extraTestFilesByTier, {
    fast: ["packages/mid/test/uses-leaf.test.ts"],
    contract: ["packages/core/test/via-fixture.contract.test.ts"],
    integration: [],
  });

  const midChanged = selectTests(["packages/mid/src/index.ts"], { rootDir: root });
  assert.deepEqual(midChanged.affectedPackages, ["leaf", "mid"]);
  assert.deepEqual(midChanged.extraTestFiles, [
    "packages/core/test/uses-mid-rel.integration.test.ts",
    "packages/core/test/via-fixture.contract.test.ts",
  ]);

  // Undeclared src -> src import expands affectedPackages closure too.
  write(
    "packages/core/src/undeclared.ts",
    'import { leafValue } from "../../leaf/src/index.ts";\nexport { leafValue };\n',
  );
  const undeclaredSrc = selectTests(["packages/leaf/src/index.ts"], { rootDir: root });
  assert.deepEqual(undeclaredSrc.affectedPackages, ["core", "leaf", "mid"]);

  // Deleted production target still captures its cross-package test importer.
  rmSync(path.join(root, "packages/leaf/src/helper.ts"));
  rmSync(path.join(root, "packages/core/src/undeclared.ts"));
  const deletedTarget = selectTests(["packages/leaf/src/helper.ts"], { rootDir: root });
  assert.deepEqual(deletedTarget.affectedPackages, ["leaf"]);
  assert.ok(deletedTarget.extraTestFiles.includes("packages/core/test/via-fixture.contract.test.ts"));

  // Unresolved cross-package import fails closed to full scope.
  write(
    "packages/mid/test/broken-cross.test.ts",
    '// harness-test-tier: fast\nimport "@harness-anything/ghost/missing";\n',
  );
  const unresolvedCross = selectTests(["packages/leaf/src/index.ts"], { rootDir: root });
  assert.equal(unresolvedCross.scope, "full");
  assert.equal(unresolvedCross.fullScope, true);
  assert.ok(unresolvedCross.fallbackReasons.some((reason) => reason.includes("unresolved cross-package import edges")));
});
