// harness-test-tier: contract
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { auditDurableActionAuthorization } from "../ontology-durable-action-authorization.mjs";
import { baselineAuthorizationInputs } from "./authorization-baseline.mjs";
import { replaceSourceOnce, runGit } from "./helpers.mjs";
import { scanOntologyText } from "../ontology-closure-scan.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const inputs = await baselineAuthorizationInputs();

function sourceCopy(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "daemon-source-authority-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "packages"));
  for (const entry of readdirSync(path.join(repoRoot, "packages"))) {
    const target = path.join(dir, "packages", entry);
    if (["daemon", "authorization", "application"].includes(entry)) {
      cpSync(path.join(repoRoot, "packages", entry, "src"), path.join(target, "src"), { recursive: true });
      cpSync(path.join(repoRoot, "packages", entry, "package.json"), path.join(target, "package.json"));
    } else symlinkSync(path.join(repoRoot, "packages", entry), target, "dir");
  }
  // Native entries are shared across owners; include every upstream-declared daemon script.
  cpSync(path.join(repoRoot, "packages/daemon/scripts"), path.join(dir, "packages/daemon/scripts"), {
    recursive: true,
  });
  cpSync(
    path.join(repoRoot, "packages/daemon/tsconfig.build.json"),
    path.join(dir, "packages/daemon/tsconfig.build.json"),
  );
  symlinkSync(path.join(repoRoot, "tools"), path.join(dir, "tools"), "dir");
  symlinkSync(path.join(repoRoot, "node_modules"), path.join(dir, "node_modules"), "dir");
  runGit(dir, ["init", "--quiet"]);
  runGit(dir, ["config", "core.excludesFile", "/dev/null"]);
  return dir;
}

// CH1: a target-limited cache for one bin must cover every action using that bin.
test("a native entry cache covers both owners and rejects a detached registered source", (t) => {
  const dir = sourceCopy(t);
  const file = "packages/daemon/src/native-source-proof.ts";
  const text = `import { writeFileSync } from "node:fs";
function first() { writeFileSync("/tmp/native-proof-first", "first"); }
function second() { writeFileSync("/tmp/native-proof-second", "second"); }
first();
second();
`;
  writeFileSync(path.join(dir, file), text);
  const packageFile = path.join(dir, "packages/daemon/package.json");
  const manifest = JSON.parse(readFileSync(packageFile, "utf8"));
  manifest.bin["native-source-proof"] = "dist/native-source-proof.js";
  writeFileSync(packageFile, JSON.stringify(manifest));
  writeFileSync(
    path.join(dir, "packages/daemon/tsconfig.build.json"),
    JSON.stringify({
      compilerOptions: { rootDir: "src", outDir: "dist" },
      include: ["src/**/*.ts"],
    }),
  );
  const sources = scanOntologyText(file, text).filter(
    (row) => row.category === "action" && row.name === "writeFileSync",
  );
  assert.equal(sources.length, 2);
  const actions = sources.map((source, index) => ({
    kind: `native-source-${index}`,
    executionClass: "admin",
    residency: { scope: "host-local", writer: "caller-process" },
    receiptSettlement: "none",
    ontology: {
      authority: "local-process",
      owner: "daemon",
      entries: { "native:bin": { file, bin: "native-source-proof" } },
      sources: [{ candidateId: source.id, route: "native:bin", role: "effect" }],
    },
  }));
  const nativeInputs = { ...inputs, descriptors: [], constants: { ...inputs.constants, actionDeclarations: actions } };
  const run = () => auditDurableActionAuthorization(repoRoot, nativeInputs, { sourceRoot: dir });
  assert.deepEqual(run().findings, []);
  writeFileSync(path.join(dir, file), replaceSourceOnce(text, "second();", "void 0;", file));
  const rejected = run();
  assert.equal(rejected.sourceRows.find((row) => row.id === sources[0].id)?.ok, true);
  assert.equal(rejected.sourceRows.find((row) => row.id === sources[1].id)?.ok, false);
  assert.ok(rejected.findings.some((finding) => finding.includes(sources[1].id)));
});
