import { readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const actionFamily = "action-source-facets";
const contractFamily = "source-contract-facets";
const kernelFile = `${actionFamily}/kernel.json`;
const splitOwners = new Set(["daemon", "gui", "storage", "tools"]);
const DEFAULT_DOMAIN = fileURLToPath(new URL("../packages/kernel/src/domain/", import.meta.url));
const DEFAULT_ROOT = fileURLToPath(new URL("../", import.meta.url));
export const REFRESH_ONTOLOGY_FACETS_REMEDY = "node tools/refresh-ontology-facets.mjs --write";

function familyFiles(domain, family) {
  return readdirSync(path.join(domain, family), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => `${family}/${entry.name}`)
    .sort();
}

export function ontologyFacetShardFiles(domain) {
  return [actionFamily, contractFamily].flatMap((family) => familyFiles(domain, family));
}

const byText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const candidateFile = (id) => id.split(":")[2]?.split("#")[0];
const sourceOwner = (file) => (file?.startsWith("tools/") ? "tools" : /^packages\/([^/]+)\//u.exec(file)?.[1]);
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const mapByKey = (groups, map) =>
  Object.fromEntries(
    Object.keys(groups)
      .sort()
      .map((key) => [key, map(groups[key])]),
  );

function rowsInKeyOrder(rows, key) {
  return rows.toSorted((left, right) => byText(key(left), key(right)));
}

function actionSourceFile(file) {
  const owner = sourceOwner(file);
  if (!owner) throw new Error(`No action source package for ${file}`);
  if (!splitOwners.has(owner)) return `${actionFamily}/${owner}.json`;
  const relative = file.split("/").slice(owner === "tools" ? 1 : 2);
  if (relative[0] === "src") relative.shift();
  const module = path.posix.parse(relative.at(-1)).name;
  const namespace = relative.slice(0, -1);
  // Broad, mostly flat source directories use the leading module name as a second boundary.
  const [directory, subdirectory] = namespace;
  const prefix = module.split("-", 1)[0];
  const bucket =
    owner === "tools" && !directory
      ? [module]
      : ["daemon-host", "renderer", "scale"].includes(directory)
        ? [directory, subdirectory ?? prefix]
        : [directory ?? prefix];
  const shard = [owner, ...bucket].join("--");
  if (!/^[a-z0-9_-]+$/iu.test(shard)) throw new Error(`Invalid action source shard name for ${file}: ${shard}`);
  return `${actionFamily}/${shard.toLowerCase()}.json`;
}

function renderActionShard(file, { actions, sources }) {
  return json({
    ...(file === kernelFile ? { actions: mapByKey(actions, (row) => row) } : {}),
    sources: mapByKey(sources, (rows) => rowsInKeyOrder(rows, (row) => row.candidateId)),
  });
}

export function formatOntologyFacetShard(file, content) {
  const [family, name] = file.split("/");
  const shard = path.basename(name, ".json");
  const data = JSON.parse(content);
  if (family === actionFamily) {
    for (const rows of Object.values(data.sources)) {
      for (const { candidateId } of rows) {
        const expected = actionSourceFile(candidateFile(candidateId));
        if (expected !== file)
          throw new Error(`${candidateId} belongs in ${path.basename(expected, ".json")}, found in ${shard}`);
      }
    }
    return renderActionShard(file, data);
  }
  return json(
    mapByKey(data, ({ contracts, judgments }) => {
      const sort = (rows) => {
        for (const { id, symbol } of rows) {
          const owner = sourceOwner(symbol.split("#")[0]);
          if (owner !== shard) throw new Error(`${id} belongs in ${owner ?? "a known package"}, found in ${shard}`);
        }
        return rowsInKeyOrder(rows, (row) => row.id);
      };
      return { contracts: sort(contracts), judgments: sort(judgments) };
    }),
  );
}

async function ontologyFacetPlan(domain, rootDir, precomputedScan = null) {
  let scanResult = precomputedScan;
  if (!scanResult) {
    const { scanOntologySources } = await import("./gates/ontology-closure-scan.mjs");
    scanResult = scanOntologySources(rootDir);
  }
  const witnessed = new Map(
    scanResult.candidates.filter(({ category }) => category === "action").map(({ id, file }) => [id, file]),
  );
  const existing = new Map(
    ontologyFacetShardFiles(domain).map((file) => [file, readFileSync(path.join(domain, file), "utf8")]),
  );
  const kernel = JSON.parse(existing.get(kernelFile));
  const actions = new Map([[kernelFile, new Map()]]);
  const seen = new Map();
  const diagnostic = [];
  const stale = [];
  const next = new Map();
  for (const [file, content] of existing) {
    if (file.startsWith(`${contractFamily}/`)) {
      next.set(file, formatOntologyFacetShard(file, content));
      continue;
    }
    for (const [kind, rows] of Object.entries(JSON.parse(content).sources)) {
      for (const row of rows) {
        const source = witnessed.get(row.candidateId);
        if (!source) {
          stale.push(row.candidateId);
          diagnostic.push(`${file}: stale binding ${row.candidateId}`);
          continue;
        }
        if (!Object.hasOwn(kernel.actions, kind)) throw new Error(`${file}: undeclared action ${kind}`);
        const expected = actionSourceFile(source);
        if (file !== expected) diagnostic.push(`${file}: ${row.candidateId} belongs in ${expected}`);
        const prior = seen.get(row.candidateId);
        const binding = JSON.stringify([kind, row]);
        if (prior) {
          // A retry can see the same binding at both ends of an interrupted move.
          if (prior.file === file || prior.binding !== binding || (prior.file !== expected && file !== expected))
            throw new Error(`Duplicate action source ${row.candidateId}`);
          continue;
        }
        seen.set(row.candidateId, { file, binding });
        const groups = actions.get(expected) ?? new Map();
        const bindings = groups.get(kind) ?? [];
        bindings.push(row);
        groups.set(kind, bindings);
        actions.set(expected, groups);
      }
    }
  }
  for (const file of [...actions.keys()].sort()) {
    const rendered = renderActionShard(file, {
      actions: kernel.actions,
      sources: Object.fromEntries(actions.get(file)),
    });
    next.set(file, rendered);
  }
  return { existing, next, diagnostic, stale };
}

export async function checkOntologyFacetShards(
  domain = DEFAULT_DOMAIN,
  rootDir = DEFAULT_ROOT,
  precomputedScan = null,
) {
  const { existing, next, diagnostic } = await ontologyFacetPlan(domain, rootDir, precomputedScan);
  const drifted = [...new Set([...existing.keys(), ...next.keys()])]
    .filter((file) => existing.get(file)?.replaceAll("\r\n", "\n") !== next.get(file))
    .sort();
  return { ok: drifted.length === 0, checked: next.size, drifted, diagnostic };
}

export async function writeOntologyFacetShards(domain = DEFAULT_DOMAIN, rootDir = DEFAULT_ROOT) {
  const { existing, next, stale } = await ontologyFacetPlan(domain, rootDir);
  const updated = [];
  // Install destinations before removing old shards so a failed write cannot drop a binding.
  for (const [file, expected] of next) {
    const raw = existing.get(file);
    const fullPath = path.join(domain, file);
    if (raw !== expected) {
      writeFileSync(fullPath, expected, "utf8");
      updated.push(file);
    }
  }
  for (const file of existing.keys()) {
    if (!next.has(file)) {
      unlinkSync(path.join(domain, file));
      updated.push(file);
    }
  }
  return { checked: next.size, updated: updated.sort(), stale: stale.sort() };
}

const usage =
  "usage: node tools/refresh-ontology-facets.mjs [--check | --write | <facet-directory>/<shard>.json] [--domain <dir>] [--root <dir>]";

function parseCliArgs(argv) {
  const options = { domain: DEFAULT_DOMAIN, rootDir: DEFAULT_ROOT, mode: null, file: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--check" || arg === "--write") {
      if (options.mode && options.mode !== arg) throw new Error(usage);
      options.mode = arg;
    } else if (arg === "--domain" || arg === "--root") {
      const value = argv[++index];
      if (!value || value.startsWith("--")) throw new Error(`${arg} requires a directory path`);
      options[arg === "--domain" ? "domain" : "rootDir"] = path.resolve(value);
    } else {
      if (options.file || arg.startsWith("--")) throw new Error(usage);
      options.file = arg;
    }
  }
  if (options.file && options.mode) throw new Error(usage);
  return options;
}

export async function main(argv = process.argv.slice(2)) {
  const { mode, domain, rootDir, file } = parseCliArgs(argv);
  if (file) {
    if (!ontologyFacetShardFiles(domain).includes(file)) throw new Error(usage);
    console.log(formatOntologyFacetShard(file, readFileSync(path.join(domain, file), "utf8")).trimEnd());
  } else if (mode === "--check") {
    const result = await checkOntologyFacetShards(domain, rootDir);
    if (!result.ok) {
      console.error("Ontology facet shards are not canonical:");
      for (const entry of [...result.drifted, ...result.diagnostic]) console.error(`- ${entry}`);
      console.error(`Run \`${REFRESH_ONTOLOGY_FACETS_REMEDY}\` to refresh ontology facet shards.`);
      return 1;
    }
    console.log(`Ontology facet shards check passed (${result.checked} shard(s)).`);
  } else {
    const result = await writeOntologyFacetShards(domain, rootDir);
    for (const id of result.stale) console.log(`Removed stale action binding ${id}`);
    console.log(
      result.updated.length
        ? `Refreshed ${result.updated.length} ontology facet file(s).`
        : `Ontology facet shards already canonical (${result.checked} shard(s)).`,
    );
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  process.exitCode = await main(process.argv.slice(2));
