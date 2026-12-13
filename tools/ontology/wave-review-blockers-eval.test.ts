// harness-test-tier: contract
/**
 * Double-Baseline Eval for Wave 1-4 High-Frequency Independent Review Blockers (dec_DD7DA3AA02A0E81DC41183154E CH4).
 *
 * Encodes 6 recurring Wave 1-4 review blockers as executable broken-vs-fixed pairs against the
 * single-pass verifier & standard static toolchain so regressions cannot re-enter main.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runDepcruiseCheck } from "../gates/depcruise-check.mjs";
import { verifyOntology } from "../verify-ontology.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const oxlintBin = path.join(repoRoot, "node_modules/oxlint/bin/oxlint");

function makeWorkspace(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const args of [
    ["init", "--quiet"],
    ["config", "user.email", "test@example.com"],
    ["config", "user.name", "Test"],
    ["config", "core.excludesFile", "/dev/null"],
  ]) {
    const res = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, res.stderr);
  }
  return dir;
}

function runTempOxlint(dir: string, file: string) {
  const cfg = JSON.parse(readFileSync(path.join(repoRoot, ".oxlintrc.json"), "utf8"));
  cfg.jsPlugins = [path.join(repoRoot, "tools/gates/eslint-rules/ha-plugin.mjs").replace(/\\/g, "/")];
  const cfgPath = path.join(dir, ".oxlintrc.json");
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  const rel = path.relative(dir, file).replace(/\\/g, "/");
  return spawnSync(process.execPath, [oxlintBin, "--quiet", "--config", cfgPath, rel], {
    cwd: dir,
    encoding: "utf8",
    windowsHide: true,
  });
}

test("Eval 1 (Wave 4A): AuthorizedCapability forgery cast is blocked; valid minting passes", (t) => {
  const dir = makeWorkspace(t, "eval-w4a-");
  mkdirSync(path.join(dir, "packages/daemon/src"), { recursive: true });
  mkdirSync(path.join(dir, "packages/kernel/src/domain"), { recursive: true });

  const broken = path.join(dir, "packages/daemon/src/forged.ts");
  writeFileSync(broken, "export const cap = (raw as unknown) as AuthorizedCapability;\n");
  const brokenRes = runTempOxlint(dir, broken);
  assert.notEqual(brokenRes.status, 0, "broken baseline must fail");

  const fixed = path.join(dir, "packages/kernel/src/domain/authorization-capability.ts");
  writeFileSync(
    fixed,
    "export function mint(scope: unknown) { return Object.freeze(scope) as AuthorizedCapability; }\n",
  );
  const fixedRes = runTempOxlint(dir, fixed);
  assert.equal(fixedRes.status, 0, `fixed baseline must pass: ${fixedRes.stdout}${fixedRes.stderr}`);
});

test("Eval 2 (Wave 2C/1): Raw SQL or DB driver import outside packages/storage is blocked; storage adapter passes", (t) => {
  const dir = makeWorkspace(t, "eval-db-");
  writeFileSync(
    path.join(dir, ".dependency-cruiser.cjs"),
    readFileSync(path.join(repoRoot, ".dependency-cruiser.cjs"), "utf8"),
  );
  writeFileSync(
    path.join(dir, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", target: "ESNext" } }),
  );
  mkdirSync(path.join(dir, "packages/daemon/src"), { recursive: true });
  mkdirSync(path.join(dir, "packages/storage/src"), { recursive: true });

  // Fixed baseline first: DB driver inside packages/storage/src
  writeFileSync(
    path.join(dir, "packages/storage/src/repo.ts"),
    'import { DatabaseSync } from "node:sqlite"; export const d = DatabaseSync;\n',
  );
  const fixed = runDepcruiseCheck(dir, { useCache: false });
  assert.equal(fixed.ok, true, fixed.output);

  // Broken baseline: DB driver inside packages/daemon/src
  writeFileSync(
    path.join(dir, "packages/daemon/src/direct-db.ts"),
    'import { DatabaseSync } from "node:sqlite"; export const d = DatabaseSync;\n',
  );
  const broken = runDepcruiseCheck(dir, { useCache: false });
  assert.equal(broken.ok, false);
  assert.match(broken.output, /db-driver-storage-only/u);
});

test("Eval 3 (Wave 2D/3): Swallowed catch failure vs fail-closed error handling", (t) => {
  const dir = makeWorkspace(t, "eval-swallow-");
  mkdirSync(path.join(dir, "packages/daemon/src"), { recursive: true });

  const broken = path.join(dir, "packages/daemon/src/swallow.ts");
  writeFileSync(broken, "export function readSafe() { try { return JSON.parse('{}'); } catch { return null; } }\n");
  const brokenRes = runTempOxlint(dir, broken);
  assert.notEqual(brokenRes.status, 0, "swallowed catch failure must be blocked");

  const fixed = path.join(dir, "packages/daemon/src/fail-closed.ts");
  writeFileSync(
    fixed,
    "export function readStrict() { try { return JSON.parse('{}'); } catch (err) { console.error(err); throw err; } }\n",
  );
  const fixedRes = runTempOxlint(dir, fixed);
  assert.equal(fixedRes.status, 0, `fail-closed baseline must pass: ${fixedRes.stdout}${fixedRes.stderr}`);
});

test("Eval 4 (Wave 1/4): Wall-clock sleep/deadline polling in integration tests vs event arrival wait", (t) => {
  const dir = makeWorkspace(t, "eval-poll-");
  mkdirSync(path.join(dir, "packages/daemon/test"), { recursive: true });

  const broken = path.join(dir, "packages/daemon/test/flaky.integration.test.ts");
  writeFileSync(
    broken,
    "// harness-test-tier: integration\nexport async function wait() { const end = Date.now() + 200; while (Date.now() < end) {} }\n",
  );
  const brokenRes = runTempOxlint(dir, broken);
  assert.notEqual(brokenRes.status, 0, "wall-clock deadline loop must be blocked");

  const fixed = path.join(dir, "packages/daemon/test/clean.integration.test.ts");
  writeFileSync(
    fixed,
    "// harness-test-tier: integration\nexport async function wait(waitForArrival: () => Promise<void>) { await waitForArrival(); }\n",
  );
  const fixedRes = runTempOxlint(dir, fixed);
  assert.equal(fixedRes.status, 0, `event-arrival wait must pass: ${fixedRes.stdout}${fixedRes.stderr}`);
});

test("Eval 5 (Wave 2/3): Windows portability unguarded /bin/sh exec vs win32-guarded execution", async (t) => {
  const dir = makeWorkspace(t, "eval-win32-");
  mkdirSync(path.join(dir, "packages/daemon/src"), { recursive: true });
  mkdirSync(path.join(dir, "tools/gate-allowlists"), { recursive: true });
  writeFileSync(
    path.join(dir, "tools/gate-allowlists/check-windows-portability.json"),
    JSON.stringify({
      schema: "harness-anything/gate-allowlist/v1",
      gateId: "check-windows-portability",
      entries: {
        hardcodedTmpSock: [],
        unguardedCmdSpawn: [],
        unguardedPosixModeAssertion: [],
        unguardedPosixShellExec: [],
        unguardedSigkillSignalAssertion: [],
        forbiddenPowershellCimProbe: [],
      },
    }),
  );

  // Fixed baseline: guarded by process.platform !== "win32"
  const probe = path.join(dir, "packages/daemon/src/shell.ts");
  writeFileSync(
    probe,
    "import { spawnSync } from 'node:child_process';\nexport function run() { if (process.platform !== 'win32') return spawnSync('/bin/sh', ['-c', 'echo ok']); }\n",
  );
  const fixed = await verifyOntology({ rootDir: dir, checks: ["check-windows-portability"] });
  assert.equal(fixed.ok, true, JSON.stringify(fixed.results, null, 2));

  // Broken baseline: unguarded POSIX shell exec
  writeFileSync(
    probe,
    "import { spawnSync } from 'node:child_process';\nexport function run() { return spawnSync('/bin/sh', ['-c', 'echo bad']); }\n",
  );
  const broken = await verifyOntology({ rootDir: dir, checks: ["check-windows-portability"] });
  assert.equal(broken.ok, false);
  assert.match(broken.results[0].violations.join("\n"), /unguarded-posix-shell-exec/u);
});

test("Eval 6 (Wave 4B): File size ceiling zero-allowlist ratchet (>2000 lines blocked, <=2000 lines passes)", async (t) => {
  const dir = makeWorkspace(t, "eval-ratchet-");
  mkdirSync(path.join(dir, "packages/kernel/src"), { recursive: true });
  mkdirSync(path.join(dir, "tools"), { recursive: true });

  const file = path.join(dir, "packages/kernel/src/module.ts");
  writeFileSync(file, "export const small = 1;\n");
  const fixed = await verifyOntology({ rootDir: dir, checks: ["check-file-complexity"] });
  assert.equal(fixed.ok, true);

  writeFileSync(file, `${Array.from({ length: 2001 }, (_, i) => `export const x${i} = ${i};`).join("\n")}\n`);
  const broken = await verifyOntology({ rootDir: dir, checks: ["check-file-complexity"] });
  assert.equal(broken.ok, false);
  assert.match(broken.results[0].violations.join("\n"), /exceeds max 2000/u);
});
