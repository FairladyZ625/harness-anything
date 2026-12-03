// harness-test-tier: fast
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { deriveTestTierManifest } from "./test-tier-manifest.mjs";
import {
  findManagedRuntimeTierViolations,
  formatManagedRuntimeTierViolation,
  managedRuntimeDownloadSite,
} from "./managed-runtime-tier-boundary.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const pgDir = "packages/storage/test/postgres";
const pgSink = `${pgDir}/managed-postgres.fixture.ts`;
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
  [pgSink]:
    'import { ManagedRbacService } from "@harness-anything/authorization/keycloak/managed-rbac-service";\n' +
    "export const binaries = () => new ManagedRbacService(root, host()).ensurePostgresBinaries();\n",
  [runtimeFixture]:
    'import { binaries } from "./managed-postgres.fixture.ts";\nexport async function pgRuntimeFixture() {}\n',
};

const keycloakBootstrap = (ports) =>
  `const service = createIdentityManagement(root${ports});\nawait service.run({ operation: "bootstrap", mode: "managed" });\n`;

test("the real managed PostgreSQL fixture and managed Keycloak bootstrap are detected as download sites", () => {
  for (const file of [pgSink, "packages/daemon/test/managed-rbac-relocation.integration.test.ts"]) {
    assert.notEqual(managedRuntimeDownloadSite(file, readFileSync(path.join(repoRoot, file), "utf8")), null, file);
  }
});

test("positive control: a fast or contract test reaching pgRuntimeFixture is rejected with its chain and fix", () => {
  for (const tier of ["fast", "contract"]) {
    const file = `${pgDir}/misfiled.test.ts`;
    const violations = check({
      ...fixtures,
      [file]: `// harness-test-tier: ${tier}\nimport { pgRuntimeFixture } from "./pg-runtime.fixture.ts";\n`,
    });
    assert.deepEqual(violations, [{ file, tier, chain: [file, runtimeFixture, pgSink], line: 2 }]);
    const message = formatManagedRuntimeTierViolation(violations[0]);
    assert.match(message, new RegExp(`${tier} test reaches a managed runtime download`, "u"));
    assert.match(message, /misfiled\.test\.ts -> .*pg-runtime\.fixture\.ts -> .*managed-postgres\.fixture\.ts:2/u);
    assert.match(message, /\*\.integration\.test\.\*/u);
    assert.match(message, /harness-test-tier: integration/u);
  }
});

test("positive control: a fast test bootstrapping managed Keycloak with the network fetch is rejected", () => {
  const cases = {
    "packages/daemon/test/kc-default.test.ts": keycloakBootstrap(""),
    "packages/daemon/test/kc-no-fetch.test.ts": keycloakBootstrap(', { platform: "linux" }'),
    "packages/daemon/test/kc-global.test.ts": keycloakBootstrap(", { fetch: globalThis.fetch }"),
    "packages/daemon/test/kc-new.test.ts":
      "const service = new ManagedRbacService(root, host, { spawn });\nawait service.run({ mode: 'managed' });\n",
    "packages/daemon/test/kc-upgrade.test.ts":
      'const s = createIdentityManagement(root, { fetch });\nawait s.run({ operation: "upgrade", mode: "managed" });\n',
    "packages/daemon/test/kc-const-global.test.ts":
      "const ports = { fetch: globalThis.fetch };\nconst service = createIdentityManagement(root, ports);\n" +
      'await service.run({ operation: "bootstrap", mode: "managed" });\n',
    "packages/daemon/test/kc-const-empty.test.ts": `const ports = {};\n${keycloakBootstrap(", ports")}`,
    "packages/daemon/test/kc-const-alias.test.ts":
      "const net = globalThis.fetch;\nconst base = { fetch: net };\nconst ports = { ...base };\n" +
      keycloakBootstrap(", ports"),
    "packages/daemon/test/kc-override.test.ts":
      "const fake = async () => new Response(null);\n" +
      keycloakBootstrap(", { fetch: fake, ...{ fetch: globalThis.fetch } }"),
    "packages/daemon/test/kc-unknown-ports.test.ts": keycloakBootstrap(", managedPorts"),
    "packages/daemon/test/kc-helper-uncalled.test.ts": `export async function boot(ports) {\n${keycloakBootstrap(", ports")}}\n`,
    "packages/daemon/test/kc-helper-global.test.ts":
      "const make = (ports) => new ManagedRbacService(root, host, { platform: 'linux', ...ports });\n" +
      "await make({ fetch: async () => new Response(null) }).ensurePostgresBinaries();\n" +
      "await make({ fetch: globalThis.fetch }).ensurePostgresBinaries();\n",
    "packages/daemon/test/kc-unknown-spread.test.ts": keycloakBootstrap(", { ...ports }"),
    "packages/daemon/test/kc-unknown-fetch.test.ts":
      "const s = new ManagedRbacService(root, host, { fetch: fake });\nawait s.ensurePostgresBinaries();\n",
  };
  for (const [file, source] of Object.entries(cases)) {
    const violations = check({ [file]: `// harness-test-tier: fast\n${source}` });
    assert.equal(violations.length, 1, file);
    assert.deepEqual(violations[0].chain, [file], file);
    assert.match(formatManagedRuntimeTierViolation(violations[0]), /PostgreSQL\/Keycloak\/Java/u);
  }
  const helper = "packages/daemon/test/kc.fixture.ts";
  const viaHelper = check({
    [helper]: keycloakBootstrap(""),
    "packages/daemon/test/kc-helper.test.ts": '// harness-test-tier: contract\nimport "./kc.fixture.ts";\n',
  });
  assert.deepEqual(viaHelper, [
    {
      file: "packages/daemon/test/kc-helper.test.ts",
      tier: "contract",
      chain: ["packages/daemon/test/kc-helper.test.ts", helper],
      line: 1,
    },
  ]);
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
    assert.equal(violations[0].chain.at(-1), pgSink);
  }
});

test("negative control: integration tests and fast tests with a fake fetch or no runtime install pass", () => {
  assert.deepEqual(
    check({
      ...fixtures,
      [`${pgDir}/real-pg.integration.test.ts`]:
        '// harness-test-tier: integration\nimport { pgRuntimeFixture } from "./pg-runtime.fixture.ts";\n',
      "packages/daemon/test/kc-real.integration.test.ts": `// harness-test-tier: integration\n${keycloakBootstrap("")}`,
      "packages/daemon/test/kc-fake-fetch.test.ts": `// harness-test-tier: fast\n${keycloakBootstrap(
        ", { fetch: async () => new Response(null) }",
      )}`,
      "packages/daemon/test/kc-local-fetch.test.ts":
        "// harness-test-tier: fast\nconst fetch = async () => new Response(null);\n" +
        keycloakBootstrap(", { fetch }"),
      "packages/daemon/test/kc-const-fake.test.ts":
        "// harness-test-tier: fast\nconst ports = { fetch: async () => new Response(null) };\n" +
        keycloakBootstrap(", ports"),
      "packages/daemon/test/kc-spread-fake.test.ts":
        '// harness-test-tier: fast\nimport { fakeFetch } from "./fake-fetch.ts";\nconst base = { fetch: fakeFetch };\n' +
        keycloakBootstrap(", { ...base, platform: 'linux' }"),
      "packages/daemon/test/kc-method-fetch.test.ts": `// harness-test-tier: fast\n${keycloakBootstrap(
        ", { async fetch() { return new Response(null); } }",
      )}`,
      "packages/daemon/test/kc-helper-fake.test.ts":
        "// harness-test-tier: fast\nfunction make(root, ports) {\n" +
        "  return new ManagedRbacService(root, host, { platform: 'linux', ...ports });\n}\n" +
        "await make(root, { fetch: async () => new Response(null) }).ensurePostgresBinaries();\n",
      "packages/daemon/test/kc-external.test.ts":
        '// harness-test-tier: fast\nconst s = createIdentityManagement(root);\nawait s.run({ mode: "external", url });\n',
      "packages/daemon/test/kc-health.test.ts":
        '// harness-test-tier: fast\nconst s = createIdentityManagement(root);\nawait s.run({ mode: "managed", operation: "health" });\n',
      "packages/daemon/test/kc-download-retry.test.ts":
        "// harness-test-tier: fast\nfunction fake() {}\nconst s = new ManagedRbacService(root, host, { fetch: fake });\n" +
        "await s.ensurePostgresBinaries();\n",
      [`${pgDir}/pure.test.ts`]:
        '// harness-test-tier: fast\nimport { Pool } from "pg";\nimport { helper } from "./pure.helper.ts";\n// pgRuntimeFixture is only named in a comment\n',
      [`${pgDir}/pure.helper.ts`]: 'export const helper = "new ManagedRbacService(root).ensurePostgresBinaries()";\n',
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
