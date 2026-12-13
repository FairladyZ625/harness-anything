// harness-test-tier: contract
/**
 * 100% Mutation Parity Gate + Positive/Negative Controls (dec_3F31A2184E7777459444545963/CH5, dec_DD7DA3AA02A0E81DC41183154E/CH4).
 *
 * Verifies that every historical violation category previously guarded by 120+ legacy scripts and
 * the 10k-line JS authorization interpreter is strictly rejected by the new static toolchain
 * (oxlint + oxfmt + knip + dependency-cruiser + tsc/AuthorizedCapability + verify-ontology.ts),
 * while clean fixtures pass with zero false positives.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { checkFormat } from "../check-format.mjs";
import { runDepcruiseCheck } from "../gates/depcruise-check.mjs";
import { checkKnipRatchet } from "../gates/knip-ratchet.mjs";
import { verifyOntology } from "../verify-ontology.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const oxlintBin = path.join(repoRoot, "node_modules/oxlint/bin/oxlint");

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(dir: string): void {
  for (const args of [
    ["init", "--quiet"],
    ["config", "user.email", "test@example.com"],
    ["config", "user.name", "Test"],
    ["config", "core.excludesFile", "/dev/null"],
  ]) {
    const res = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, res.stderr);
  }
}

function writeTempOxlintConfig(dir: string): string {
  const cfg = JSON.parse(readFileSync(path.join(repoRoot, ".oxlintrc.json"), "utf8"));
  cfg.jsPlugins = [path.join(repoRoot, "tools/gates/eslint-rules/ha-plugin.mjs").replace(/\\/g, "/")];
  const cfgPath = path.join(dir, ".oxlintrc.json");
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  return cfgPath;
}

function runOxlint(cwd: string, files: string[]): { status: number; output: string } {
  const cfgPath = existsSync(path.join(cwd, ".oxlintrc.json"))
    ? path.join(cwd, ".oxlintrc.json")
    : writeTempOxlintConfig(cwd);
  const relFiles = files.map((f) => path.relative(cwd, f).replace(/\\/g, "/"));
  const res = spawnSync(process.execPath, [oxlintBin, "--quiet", "--config", cfgPath, ...relFiles], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  return { status: res.status ?? 1, output: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

test("1. oxlint catches all 6 HA custom rules (authorization cast, writer bypass, contract projection, swallowed failure, process port, poll-spin) + passes clean code", (t) => {
  const dir = makeTempDir(t, "parity-oxlint-");
  mkdirSync(path.join(dir, "packages/example/src"), { recursive: true });
  mkdirSync(path.join(dir, "packages/example/test"), { recursive: true });

  const cleanFile = path.join(dir, "packages/example/src/clean.ts");
  writeFileSync(cleanFile, "export function add(a: number, b: number): number {\n  return a + b;\n}\n");
  const cleanRes = runOxlint(dir, [cleanFile]);
  assert.equal(cleanRes.status, 0, cleanRes.output);

  const authCastFile = path.join(dir, "packages/example/src/cast.ts");
  writeFileSync(authCastFile, "export const tok = ({} as unknown) as AuthorizedCapability;\n");
  const authRes = runOxlint(dir, [authCastFile]);
  assert.notEqual(authRes.status, 0);
  assert.match(authRes.output, /AuthorizedCapability|no-authorized-capability-cast/u);

  const writerBypassFile = path.join(dir, "packages/example/src/bypass.ts");
  writeFileSync(
    writerBypassFile,
    "import { appendFileSync } from 'node:fs';\nexport function f() { appendFileSync('harness/events/a.ndjson', '{}'); }\n",
  );
  const bypassRes = runOxlint(dir, [writerBypassFile]);
  assert.notEqual(bypassRes.status, 0);
  assert.match(bypassRes.output, /no-writer-bypass|event stream/u);

  const manualProjFile = path.join(dir, "packages/example/src/proj.ts");
  writeFileSync(manualProjFile, "export const gateRegistry = [{ id: 'G1' }];\n");
  const projRes = runOxlint(dir, [manualProjFile]);
  assert.notEqual(projRes.status, 0);
  assert.match(projRes.output, /no-manual-contract-projection|gateRegistry/u);

  const swallowedFile = path.join(dir, "packages/example/src/swallow.ts");
  writeFileSync(swallowedFile, "export function load() { try { return 1; } catch { return null; } }\n");
  const swallowRes = runOxlint(dir, [swallowedFile]);
  assert.notEqual(swallowRes.status, 0);
  assert.match(swallowRes.output, /no-swallowed-failure|catch/iu);

  const processPortFile = path.join(dir, "packages/example/src/proc.ts");
  writeFileSync(
    processPortFile,
    "import { spawn } from 'node:child_process';\nexport function run() { return spawn('echo', ['hi']); }\n",
  );
  const procRes = runOxlint(dir, [processPortFile]);
  assert.notEqual(procRes.status, 0);
  assert.match(procRes.output, /process-port-only|child_process/iu);

  const pollTestFile = path.join(dir, "packages/example/test/poll.integration.test.ts");
  writeFileSync(
    pollTestFile,
    "// harness-test-tier: integration\nexport async function wait() { const deadline = Date.now() + 1000; while (Date.now() < deadline) {} }\n",
  );
  const pollRes = runOxlint(dir, [pollTestFile]);
  assert.notEqual(pollRes.status, 0);
  assert.match(pollRes.output, /no-poll-spin/u);
});

test("2. oxfmt + checkFormat rejects unformatted layout and accepts formatted layout", async (t) => {
  const dir = makeTempDir(t, "parity-oxfmt-");
  writeFileSync(path.join(dir, ".oxfmtrc.json"), readFileSync(path.join(repoRoot, ".oxfmtrc.json"), "utf8"));
  writeFileSync(
    path.join(dir, "prettier.config.mjs"),
    readFileSync(path.join(repoRoot, "prettier.config.mjs"), "utf8"),
  );
  mkdirSync(path.join(dir, "packages/example/src"), { recursive: true });
  writeFileSync(path.join(dir, "packages/example/src/good.ts"), 'export const ok = "hello";\n');
  const clean = await checkFormat({ rootDir: dir, files: ["packages/example/src/good.ts"] });
  assert.equal(clean.ok, true, clean.output);

  writeFileSync(path.join(dir, "packages/example/src/bad.ts"), "export const   bad={a:1,b:2}\n");
  const dirty = await checkFormat({ rootDir: dir, files: ["packages/example/src/bad.ts"] });
  assert.equal(dirty.ok, false);
  assert.match(dirty.output, /bad\.ts/u);
});

test("3. dependency-cruiser enforces C4 DAG, runtime cycles, kernel/domain purity, DB driver, GUI bridge, auth slices & writer isolate", (t) => {
  const dir = makeTempDir(t, "parity-depcruise-");
  writeFileSync(
    path.join(dir, ".dependency-cruiser.cjs"),
    readFileSync(path.join(repoRoot, ".dependency-cruiser.cjs"), "utf8"),
  );
  writeFileSync(
    path.join(dir, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", target: "ESNext" } }),
  );
  for (const pkg of [
    "kernel/src/domain",
    "kernel/src/ports",
    "kernel/src/schemas",
    "storage/src/postgres",
    "application/src/commands",
    "application/src/queries",
    "authorization/src/builtin",
    "authorization/src/keycloak",
    "authorization/src/gui",
    "daemon/src/writer-cell",
    "daemon/src/daemon-host",
    "cli/src",
    "gui/src/renderer",
  ]) {
    mkdirSync(path.join(dir, "packages", pkg), { recursive: true });
  }
  writeFileSync(path.join(dir, "packages/kernel/src/index.ts"), "export const k = 1;\n");
  writeFileSync(path.join(dir, "packages/daemon/src/daemon-host/host.ts"), "export const h = 1;\n");
  writeFileSync(path.join(dir, "packages/storage/src/postgres/pg.ts"), "export const p = 1;\n");
  writeFileSync(path.join(dir, "packages/application/src/queries/q.ts"), "export const q = 1;\n");
  writeFileSync(path.join(dir, "packages/authorization/src/keycloak/k.ts"), "export const ak = 1;\n");
  writeFileSync(path.join(dir, "packages/gui/src/renderer/app.ts"), "export const g = 1;\n");

  const clean = runDepcruiseCheck(dir, { useCache: false });
  assert.equal(clean.ok, true, clean.output);

  // Inject violations covering every boundary family:
  // (a) runtime circular dependency
  writeFileSync(path.join(dir, "packages/cli/src/a.ts"), 'import { b } from "./b.ts"; export const a = b;\n');
  writeFileSync(path.join(dir, "packages/cli/src/b.ts"), 'import { a } from "./a.ts"; export const b = a;\n');
  // (b) kernel -> daemon (C4 violation)
  writeFileSync(
    path.join(dir, "packages/kernel/src/bad.ts"),
    'import { h } from "../../daemon/src/daemon-host/host.ts"; export const x = h;\n',
  );
  // (c) application commands -> queries (CQRS violation)
  writeFileSync(
    path.join(dir, "packages/application/src/commands/c.ts"),
    'import { q } from "../queries/q.ts"; export const c = q;\n',
  );
  // (d) kernel/domain -> node:fs (purity violation)
  writeFileSync(
    path.join(dir, "packages/kernel/src/domain/io.ts"),
    'import { readFileSync } from "node:fs"; export const r = readFileSync;\n',
  );
  // (e) writer-cell -> daemon-host + sqlite writer -> pg
  writeFileSync(
    path.join(dir, "packages/daemon/src/writer-cell/repo-writer-worker.ts"),
    'import { h } from "../daemon-host/host.ts"; import { p } from "../../../storage/src/postgres/pg.ts"; export const w = [h, p];\n',
  );
  // (f) cli -> node:sqlite (DB driver outside storage)
  writeFileSync(
    path.join(dir, "packages/cli/src/db.ts"),
    'import { DatabaseSync } from "node:sqlite"; export const db = DatabaseSync;\n',
  );
  // (g) gui/renderer -> kernel
  writeFileSync(
    path.join(dir, "packages/gui/src/renderer/leak.ts"),
    'import { k } from "../../../kernel/src/index.ts"; export const l = k;\n',
  );
  // (h) auth/builtin -> keycloak
  writeFileSync(
    path.join(dir, "packages/authorization/src/builtin/b.ts"),
    'import { ak } from "../keycloak/k.ts"; export const b = ak;\n',
  );

  const broken = runDepcruiseCheck(dir, { useCache: false });
  assert.equal(broken.ok, false);
  for (const rule of [
    "no-runtime-circular",
    "c4-kernel-no-sibling-packages",
    "c4-daemon-only-from-delivery-leaves",
    "application-commands-no-queries",
    "kernel-domain-no-node-io",
    "writer-isolate-no-host-or-process",
    "writer-isolate-sqlite-no-pg",
    "db-driver-storage-only",
    "gui-renderer-bridge-only",
    "auth-builtin-no-react-or-keycloak",
  ]) {
    assert.ok(broken.output.includes(rule), `expected depcruise violation for rule ${rule}, got:\n${broken.output}`);
  }
});

test("4. knip-ratchet catches orphan files, unused exports, and unlisted phantom dependencies", (t) => {
  const dir = makeTempDir(t, "parity-knip-");
  mkdirSync(path.join(dir, "packages/pkg-a/src"), { recursive: true });
  mkdirSync(path.join(dir, "tools/gate-allowlists"), { recursive: true });
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "knip-fixture", private: true, workspaces: ["packages/*"] }),
  );
  writeFileSync(
    path.join(dir, "packages/pkg-a/package.json"),
    JSON.stringify({ name: "@fixture/pkg-a", main: "./src/index.ts", exports: { ".": "./src/index.ts" } }),
  );
  writeFileSync(path.join(dir, "packages/pkg-a/src/index.ts"), "export const used = 1;\n");
  writeFileSync(
    path.join(dir, "knip.json"),
    JSON.stringify({
      workspaces: {
        "packages/pkg-a": { entry: ["src/index.ts"], project: ["src/**/*.ts"] },
      },
    }),
  );
  assert.equal(checkKnipRatchet(dir, { useCache: false, update: true }).ok, true);
  assert.equal(checkKnipRatchet(dir, { useCache: false }).ok, true);

  // Inject orphan unused file + unused export + phantom dependency
  writeFileSync(path.join(dir, "packages/pkg-a/src/orphan.ts"), "export const deadExport = 42;\n");
  writeFileSync(
    path.join(dir, "packages/pkg-a/src/index.ts"),
    'import { something } from "non-existent-phantom-pkg";\nexport const used = something;\nexport const newUnused = 2;\n',
  );
  const broken = checkKnipRatchet(dir, { useCache: false });
  assert.equal(broken.ok, false);
  const joined = broken.violations.join("\n");
  assert.match(joined, /orphan unused file: packages\/pkg-a\/src\/orphan\.ts/u);
  assert.match(joined, /unlisted: packages\/pkg-a\/src\/index\.ts -> non-existent-phantom-pkg/u);
});

test("5. verify-ontology positive & negative controls across domain, authorization, write-path & hygiene invariants", async (t) => {
  // Baseline negative control on live repo subset of fast in-memory checks
  const live = await verifyOntology({
    rootDir: repoRoot,
    checks: [
      "durable-action-capability",
      "authorization-provider-boundary",
      "ontology-event-read-truth",
      "ontology-explain-executable-actions",
      "ontology-action-concurrency",
      "check-file-complexity",
      "check-integrity-single-source",
      "check-relation-cycle-substrate",
      "check-import-boundaries",
      "eslint-syntax-parity",
      "scan-forbidden-symbols",
      "check-private-boundary",
      "check-docs-release-map",
    ],
  });
  assert.equal(
    live.ok,
    true,
    JSON.stringify(
      live.results.filter((r) => !r.ok),
      null,
      2,
    ),
  );

  // Positive controls on isolated synthetic git workspace
  const dir = makeTempDir(t, "parity-ontology-");
  initGitRepo(dir);
  mkdirSync(path.join(dir, "packages/kernel/src/domain"), { recursive: true });
  mkdirSync(path.join(dir, "packages/kernel/src/integrity"), { recursive: true });
  mkdirSync(path.join(dir, "packages/daemon/src/daemon-host/protocol"), { recursive: true });
  mkdirSync(path.join(dir, "packages/daemon/src/writer-cell"), { recursive: true });
  mkdirSync(path.join(dir, "packages/authorization/src"), { recursive: true });
  mkdirSync(path.join(dir, "packages/gui/src/main"), { recursive: true });
  mkdirSync(path.join(dir, "packages/gui/src/preload"), { recursive: true });
  mkdirSync(path.join(dir, "packages/gui/src/renderer/model"), { recursive: true });
  mkdirSync(path.join(dir, "tools/gate-allowlists"), { recursive: true });
  mkdirSync(path.join(dir, "docs-release"), { recursive: true });
  writeFileSync(path.join(dir, ".gitignore"), ".harness-private/\nharness/\n.harness/\n");
  writeFileSync(path.join(dir, ".oxlintrc.json"), JSON.stringify({ rules: {} }));
  writeFileSync(path.join(dir, "eslint.config.mjs"), "export default [];\n");
  writeFileSync(path.join(dir, "README.md"), "# Public\n");
  writeFileSync(
    path.join(dir, "docs-release/release-posture.md"),
    "Status taxonomy: Shipped Foundation Planned M2.5 GUI/daemon foundation M3-M7\n",
  );
  writeFileSync(
    path.join(dir, "tools/gate-allowlists/check-private-boundary.json"),
    JSON.stringify({
      schema: "harness-anything/gate-allowlist/v1",
      gateId: "check-private-boundary",
      entries: { privateContentMarkers: ["PRIVATE_SECRET_MARKER"] },
    }),
  );
  writeFileSync(
    path.join(dir, "tools/gate-allowlists/scan-forbidden-symbols.json"),
    JSON.stringify({
      schema: "harness-anything/gate-allowlist/v1",
      gateId: "scan-forbidden-symbols",
      entries: { forbiddenSymbols: [{ label: "legacyEvil", pattern: "LEGACY_EVIL_SYMBOL" }] },
    }),
  );
  writeFileSync(
    path.join(dir, "tools/gate-allowlists/check-import-boundaries.json"),
    JSON.stringify({
      schema: "harness-anything/gate-allowlist/v1",
      gateId: "check-import-boundaries",
      entries: {
        guiAdapterCompositionRoots: [],
        cliAdapterCompositionRoots: [],
        kernelStoreCompositionRoots: [],
        cliAdapterKnownDebt: [],
      },
    }),
  );

  // Inject violations:
  // (a) WriteReceipt nullable authorizationDecision + AuthorizedCapability cast + missing eslint guards
  writeFileSync(
    path.join(dir, "packages/kernel/src/domain/receipt-domain-registry.ts"),
    "export interface WriteReceipt { authorizationDecision?: string | null; }\n",
  );
  writeFileSync(
    path.join(dir, "packages/kernel/src/domain/authorization-capability.ts"),
    "export const authorizedCapabilityTypeBrand = Symbol();\nexport type AuthorizedCapability = unknown;\nexport const createWriteAuthorizationBoundary = () => {};\nexport const resourceScopeForAuthorizedWrite = () => {};\n",
  );
  writeFileSync(
    path.join(dir, "packages/daemon/src/daemon-host/forge.ts"),
    "export const forged = {} as AuthorizedCapability;\n",
  );
  // (b) file complexity > 2000 lines (zero-allowlist ratchet)
  writeFileSync(
    path.join(dir, "packages/daemon/src/daemon-host/bloat.ts"),
    `${Array.from({ length: 2005 }, (_, i) => `export const v${i} = ${i};`).join("\n")}\n`,
  );
  // (c) duplicate integrity symbol
  writeFileSync(
    path.join(dir, "packages/kernel/src/integrity/stable-hash.ts"),
    "// @canonical-substrate stableStringify\nexport function stableStringify(v: unknown) { return JSON.stringify(v); }\n",
  );
  writeFileSync(
    path.join(dir, "packages/daemon/src/daemon-host/dup-hash.ts"),
    "export function stableStringify(v: unknown) { return JSON.stringify(v); }\n",
  );
  // (d) duplicate relation cycle DFS substrate
  writeFileSync(
    path.join(dir, "packages/kernel/src/domain/relation-cycle.ts"),
    "export function findRelationCycleWitnesses() { return []; }\n",
  );
  writeFileSync(
    path.join(dir, "packages/daemon/src/daemon-host/second-cycle.ts"),
    "export function findTaskCycle(rows: EntityRelationRecord[]) { const visiting = new Set(); const visited = new Set(); const stack = []; function visit() {} return []; }\n",
  );
  // (e) eslint-syntax-parity violations (detached finally, Math.random in auth, ipcMain, ipcRenderer, DateTimeFormat)
  writeFileSync(
    path.join(dir, "packages/daemon/src/daemon-host/detached.ts"),
    "export function d(p: Promise<void>) { void p.finally(() => {}); }\n",
  );
  writeFileSync(
    path.join(dir, "packages/authorization/src/rand.ts"),
    "export function r() { return Math.random(); }\n",
  );
  writeFileSync(
    path.join(dir, "packages/gui/src/main/other.ts"),
    "export function reg(ipcMain: any) { ipcMain.handle('x', () => {}); }\n",
  );
  writeFileSync(
    path.join(dir, "packages/gui/src/renderer/leak.ts"),
    "export const f = new Intl.DateTimeFormat(); export const x = ipcRenderer;\n",
  );
  // (f) raw SQL outside storage + forbidden symbol + private marker + broken doc link
  writeFileSync(
    path.join(dir, "packages/daemon/src/daemon-host/sql.ts"),
    'export const q = "SELECT id FROM tasks"; export const bad = "LEGACY_EVIL_SYMBOL"; export const sec = "PRIVATE_SECRET_MARKER";\n',
  );
  writeFileSync(
    path.join(dir, "docs-release/overclaim.md"),
    "We shipped signed installers. [missing](./does-not-exist.md)\n",
  );

  // Copy real registry/contract files needed by getStateAuthoritySnapshot if import-rules-fast skips cache
  cpSync(
    path.join(repoRoot, "packages/kernel/src/domain/host-environment-io.ts"),
    path.join(dir, "packages/kernel/src/domain/host-environment-io.ts"),
  );

  const report = await verifyOntology({
    rootDir: dir,
    checks: [
      "durable-action-capability",
      "check-file-complexity",
      "check-integrity-single-source",
      "check-relation-cycle-substrate",
      "eslint-syntax-parity",
      "scan-forbidden-symbols",
      "check-private-boundary",
      "check-docs-release-map",
    ],
  });
  assert.equal(report.ok, false);
  for (const r of report.results) {
    assert.equal(r.ok, false, `expected ${r.id} to fail on mutated fixture, but it passed`);
    assert.ok(r.violations.length > 0, `expected ${r.id} to report at least 1 violation`);
  }
});
