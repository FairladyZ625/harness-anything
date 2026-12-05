// harness-test-tier: contract
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readWorkspacePackages } from "../../public-workspaces.mjs";
import {
  REFRESH_ONTOLOGY_FACETS_REMEDY,
  checkOntologyFacetShards,
  formatOntologyFacetShard,
  ontologyFacetShardFiles,
  writeOntologyFacetShards,
} from "../../refresh-ontology-facets.mjs";
import { auditOntologyClosure } from "../ontology-closure-audit.mjs";
import { scanOntologyText } from "../ontology-closure-scan.mjs";
import { loadOntologyClosureSnapshot } from "../ontology-gate-lib.mjs";
import { makeRepo, writeRepoFile } from "./helpers.mjs";

const repo = path.resolve(import.meta.dirname, "../../..");
const domainPath = "packages/kernel/src/domain";
const domain = path.join(repo, domainPath);
const runtimeDataFiles = ["daemon", "gui", "storage", "tools", "shared"].map(
  (group) => `action-source-facets/runtime-${group}.generated.json`,
);

test("each facet family covers every workspace package and refreshes deterministically", async () => {
  const packages = [...readWorkspacePackages(repo).map(({ directory }) => path.basename(directory)), "tools"].sort();
  const files = ontologyFacetShardFiles(domain);
  for (const family of ["action-source-facets", "source-contract-facets"]) {
    const shards = files.filter((file) => file.startsWith(`${family}/`));
    const owners = new Set(shards.map((file) => path.basename(file, ".json").split("--", 1)[0]));
    assert.deepEqual([...owners].sort(), packages);
  }
  for (const file of files) {
    const text = readFileSync(path.join(domain, file), "utf8").replaceAll("\r\n", "\n");
    assert.equal(formatOntologyFacetShard(file, text), text, file);
  }
  const loader = readFileSync(path.join(domain, "action-source-facets.generated.ts"), "utf8");
  assert.equal((loader.match(/^import .* with \{ type: "json" \};$/gmu) ?? []).length, runtimeDataFiles.length);
  for (const file of runtimeDataFiles) assert.ok(loader.includes(file), file);
  const runtimeShards = runtimeDataFiles.flatMap((file) => JSON.parse(readFileSync(path.join(domain, file), "utf8")));
  assert.equal(runtimeShards.length, files.filter((file) => file.startsWith("action-source-facets/")).length);
  const sortBindings = (rows) =>
    rows.toSorted((left, right) =>
      left.candidateId < right.candidateId ? -1 : left.candidateId > right.candidateId ? 1 : 0,
    );
  assert.deepEqual(
    sortBindings(runtimeShards.flatMap(({ sources }) => Object.values(sources).flat())),
    sortBindings(
      files
        .filter((file) => file.startsWith("action-source-facets/"))
        .flatMap((file) => Object.values(JSON.parse(readFileSync(path.join(domain, file), "utf8")).sources).flat()),
    ),
  );
  const checked = await checkOntologyFacetShards(domain, repo);
  assert.deepEqual(checked, { ok: true, checked: files.length, drifted: [], diagnostic: [] });
});

test("refresh sorts its shard and rejects a source from a different package", () => {
  const file = "action-source-facets/cli.json";
  const source = (name, owner = "cli") => ({
    candidateId: `action:packages/${owner}:packages/${owner}/src/${name}.ts#run`,
    route: "run",
  });
  const a = { ...source("a"), order: 1 },
    b = { ...source("b"), order: 0 };
  assert.deepEqual(JSON.parse(formatOntologyFacetShard(file, JSON.stringify({ sources: { run: [b, a] } }))), {
    sources: { run: [a, b] },
  });
  assert.throws(
    () => formatOntologyFacetShard(file, JSON.stringify({ sources: { run: [source("run", "storage")] } })),
    /belongs in storage--run, found in cli/u,
  );
});

test("closure rejects tampering with a source or contract loaded from disk shards", (t) => {
  const repoCopy = mkdtempSync(path.join(tmpdir(), "ontology-facet-shards-"));
  t.after(() => rmSync(repoCopy, { recursive: true, force: true }));
  const target = path.join(repoCopy, domainPath);
  mkdirSync(target, { recursive: true });
  for (const name of [
    "action-declaration.ts",
    "action-source-facets.ts",
    "action-source-facets.generated.ts",
    "action-source-facets",
    "ontology-facet-order.ts",
    "source-contract-facets.ts",
    "source-contract-facets",
  ])
    cpSync(path.join(domain, name), path.join(target, name), { recursive: true });
  writeFileSync(
    path.join(target, "entity-kind-registry.ts"),
    'import { sourceContractFacets } from "./source-contract-facets.ts";\n' +
      "export const entityKindContracts = Object.entries(sourceContractFacets).map(([kind, {contracts, judgments}]) => ({kind, judgments, sourceContracts: contracts}));\n",
  );
  const analyze = (id) => {
    const file = id.split(":")[2].split("#")[0];
    const candidates = scanOntologyText(file, readFileSync(path.join(repo, file), "utf8")).filter(
      (row) => row.id === id,
    );
    assert.equal(candidates.length, 1, id);
    return auditOntologyClosure({ candidates, baseline: [], snapshot: loadOntologyClosureSnapshot(repoCopy) }).findings;
  };

  const actionFile = readdirSync(path.join(target, "action-source-facets"))
      .map((name) => path.join(target, "action-source-facets", name))
      .find((file) => (JSON.parse(readFileSync(file, "utf8")).sources?.["entity-delete"] ?? []).length > 0),
    actionShard = JSON.parse(readFileSync(actionFile, "utf8")),
    [action] = actionShard.sources["entity-delete"];
  assert.deepEqual(analyze(action.candidateId), []);
  actionShard.sources["entity-delete"].shift();
  writeFileSync(actionFile, JSON.stringify(actionShard));
  const runtimeDataFile = runtimeDataFiles
      .map((file) => path.join(target, file))
      .find((file) =>
        JSON.parse(readFileSync(file, "utf8")).some((shard) =>
          Object.values(shard.sources ?? {}).some((rows) =>
            rows.some(({ candidateId }) => candidateId === action.candidateId),
          ),
        ),
      ),
    runtimeShards = JSON.parse(readFileSync(runtimeDataFile, "utf8")),
    runtimeActionShard = runtimeShards.find((shard) =>
      Object.values(shard.sources ?? {}).some((rows) =>
        rows.some(({ candidateId }) => candidateId === action.candidateId),
      ),
    );
  runtimeActionShard.sources["entity-delete"] = runtimeActionShard.sources["entity-delete"].filter(
    ({ candidateId }) => candidateId !== action.candidateId,
  );
  writeFileSync(runtimeDataFile, JSON.stringify(runtimeShards));
  const actionFindings = analyze(action.candidateId);
  assert.deepEqual(
    actionFindings.map(({ code, id }) => [code, id]),
    [["ONTOLOGY_ACTION_UNDECLARED", action.candidateId]],
  );
  t.diagnostic(`${actionFindings[0].code} ${actionFindings[0].id}`);

  const contractFile = path.join(target, "source-contract-facets/application.json"),
    contractShard = JSON.parse(readFileSync(contractFile, "utf8")),
    [contract] = Object.values(contractShard).flatMap(({ contracts }) => contracts),
    [source] = contract.sources;
  assert.deepEqual(analyze(source.candidateId), []);
  source.route = `${contract.symbol}.wrong`;
  writeFileSync(contractFile, JSON.stringify(contractShard));
  const contractFindings = analyze(source.candidateId);
  assert.deepEqual(
    contractFindings.map(({ code, id }) => [code, id]),
    [["ONTOLOGY_JUDGMENT_DUPLICATE", source.candidateId]],
  );
  t.diagnostic(`${contractFindings[0].code} ${contractFindings[0].id}`);
});

test("refresh CLI reports stale bindings, misplaced bindings and key order drift, then repairs them", async (t) => {
  const file = "tools/fixture.mjs",
    source = 'import { writeFileSync } from "node:fs";\nwriteFileSync("first", "1");\nwriteFileSync("second", "2");\n',
    [first, second] = scanOntologyText(file, source),
    { rootDir } = makeRepo({ [file]: source }),
    domain = path.join(rootDir, domainPath),
    actionDirectory = "action-source-facets",
    target = `${actionDirectory}/tools--fixture.json`,
    wrong = `${actionDirectory}/tools--wrong.json`,
    contract = "source-contract-facets/tools.json",
    a = { candidateId: first.id, route: "first-route", role: "script", port: "tools/fixture.mjs#first", order: 3 },
    b = { candidateId: second.id, route: "second-route" },
    stale = { candidateId: "action:tools:tools/deleted-source.mjs#removed:deadbeef", route: "old" };
  const write = (name, value) => writeRepoFile(rootDir, `${domainPath}/${name}`, JSON.stringify(value, null, 2) + "\n");
  write(`${actionDirectory}/kernel.json`, {
    actions: { alpha: { owner: "alpha" }, beta: { owner: "beta" } },
    sources: {},
  });
  write(contract, {});
  write(target, { sources: { beta: [b], alpha: [a] } });
  const run = (...args) =>
    spawnSync(
      process.execPath,
      [path.join(repo, "tools/refresh-ontology-facets.mjs"), "--domain", domain, "--root", rootDir, ...args],
      {
        encoding: "utf8",
      },
    );

  assert.equal(run().status, 0);
  const canonical = readFileSync(path.join(domain, target), "utf8");
  assert.deepEqual(Object.keys(JSON.parse(canonical).sources), ["alpha", "beta"]);
  write(wrong, { sources: { alpha: [a, stale] } });
  write(target, { sources: { beta: [b] } });

  const failed = run("--check");
  assert.equal(failed.status, 1, failed.stderr);
  assert.ok(failed.stderr.includes(`${wrong}: stale binding ${stale.candidateId}`), failed.stderr);
  assert.ok(failed.stderr.includes(`${wrong}: ${a.candidateId} belongs in ${target}`), failed.stderr);
  assert.ok(failed.stderr.includes(REFRESH_ONTOLOGY_FACETS_REMEDY), failed.stderr);
  t.diagnostic(failed.stderr.trim());

  const repaired = run("--write");
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.ok(repaired.stdout.includes(`Removed stale action binding ${stale.candidateId}`), repaired.stdout);
  assert.equal(readFileSync(path.join(domain, target), "utf8"), canonical);
  assert.throws(() => readFileSync(path.join(domain, wrong), "utf8"), { code: "ENOENT" });
  assert.deepEqual((await writeOntologyFacetShards(domain, rootDir)).updated, []);
  assert.equal((await checkOntologyFacetShards(domain, rootDir)).ok, true);

  const passed = run("--check");
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /Ontology facet shards check passed/u);
  t.diagnostic(repaired.stdout.trim());
  t.diagnostic(passed.stdout.trim());
});
