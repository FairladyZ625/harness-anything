// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { deriveTestTierManifest } from "./test-tier-manifest.mjs";
import {
  findManagedRuntimeTierViolations,
  formatManagedRuntimeTierViolation,
  managedRuntimeFixtures,
} from "./managed-runtime-tier-boundary.mjs";

const pgDir = "packages/storage/test/postgres";
const sink = `${pgDir}/managed-postgres.fixture.ts`;
const runtimeFixture = `${pgDir}/pg-runtime.fixture.ts`;

function check(files) {
  const readSource = (file) => {
    if (!(file in files)) throw new Error(`unexpected read: ${file}`);
    return files[file];
  };
  const testFiles = Object.keys(files).filter((file) => /\.test\.(?:mjs|ts)$/u.test(file));
  return findManagedRuntimeTierViolations({
    repoRoot: "/unused",
    manifest: deriveTestTierManifest(testFiles, readSource),
    readSource,
    fileExists: (file) => file in files,
  });
}

const fixtures = {
  [sink]: 'import { Pool } from "pg";\nexport async function startManagedPostgresFixture() {}\n',
  [runtimeFixture]:
    'import { startManagedPostgresFixture } from "./managed-postgres.fixture.ts";\nexport async function pgRuntimeFixture() {}\n',
};

test("the boundary names the managed PostgreSQL fixture that downloads the runtime", () => {
  assert.deepEqual(managedRuntimeFixtures, [sink]);
});

test("positive control: a fast or contract test reaching pgRuntimeFixture is rejected with its chain and fix", () => {
  for (const tier of ["fast", "contract"]) {
    const file = `${pgDir}/misfiled.test.ts`;
    const violations = check({
      ...fixtures,
      [file]: `// harness-test-tier: ${tier}\nimport { pgRuntimeFixture } from "./pg-runtime.fixture.ts";\n`,
    });
    assert.deepEqual(violations, [{ file, tier, chain: [file, runtimeFixture, sink] }]);
    const message = formatManagedRuntimeTierViolation(violations[0]);
    assert.match(message, new RegExp(`${tier} test reaches a managed PostgreSQL runtime fixture`, "u"));
    assert.match(message, /misfiled\.test\.ts -> .*pg-runtime\.fixture\.ts -> .*managed-postgres\.fixture\.ts/u);
    assert.match(message, /\*\.integration\.test\.\*/u);
    assert.match(message, /harness-test-tier: integration/u);
  }
});

test("positive control: indirect reach through a cross-package helper, re-export, type import or dynamic import is rejected", () => {
  const cases = {
    "packages/daemon/test/helper-chain.test.ts": {
      "packages/daemon/test/pg.helper.ts":
        'export { pgRuntimeFixture } from "../../storage/test/postgres/pg-runtime.fixture.ts";\n',
      source: 'import { pgRuntimeFixture } from "./pg.helper.ts";\n',
    },
    "packages/daemon/test/type-only.test.ts": {
      source:
        'import type { ManagedPostgresFixture } from "../../storage/test/postgres/managed-postgres.fixture.ts";\n',
    },
    "packages/daemon/test/dynamic.test.mjs": {
      source: 'const { pgRuntimeFixture } = await import("../../storage/test/postgres/pg-runtime.fixture.ts");\n',
    },
  };
  for (const [file, { source, ...helpers }] of Object.entries(cases)) {
    const violations = check({ ...fixtures, ...helpers, [file]: `// harness-test-tier: fast\n${source}` });
    assert.equal(violations.length, 1, file);
    assert.equal(violations[0].file, file);
    assert.equal(violations[0].chain.at(-1), sink);
  }
});

test("negative control: integration tests and fast tests that stay off the fixture pass", () => {
  assert.deepEqual(
    check({
      ...fixtures,
      [`${pgDir}/real-pg.integration.test.ts`]:
        '// harness-test-tier: integration\nimport { pgRuntimeFixture } from "./pg-runtime.fixture.ts";\n',
      [`${pgDir}/pure.test.ts`]:
        '// harness-test-tier: fast\nimport { Pool } from "pg";\nimport { helper } from "./pure.helper.ts";\n// pgRuntimeFixture is only named in a comment\n',
      [`${pgDir}/pure.helper.ts`]: 'export const helper = "pgRuntimeFixture";\n',
      [`${pgDir}/contract.test.ts`]: '// harness-test-tier: contract\nimport { missing } from "./not-on-disk.ts";\n',
    }),
    [],
  );
});

test("import cycles between helpers terminate", () => {
  const violations = check({
    ...fixtures,
    "tools/a.helper.mjs": 'import "./b.helper.mjs";\n',
    "tools/b.helper.mjs": 'import "./a.helper.mjs";\n',
    "tools/cycle.test.mjs": '// harness-test-tier: fast\nimport "./a.helper.mjs";\n',
  });
  assert.deepEqual(violations, []);
});
