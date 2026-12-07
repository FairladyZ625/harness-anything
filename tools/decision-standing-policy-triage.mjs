#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { decisionScopeHasBindings, decisionStates } from "../packages/kernel/src/domain/decision-event-types.ts";
import { normalizeRelativeDocumentPath } from "../packages/kernel/src/layout/portable-path.ts";
import { readFrontmatter, readScalar } from "../packages/kernel/src/markdown/frontmatter.ts";

const repoRoot = realpathSync(resolve(import.meta.dirname, ".."));
const manifestSchema = "decision-standing-policy-triage/v1";
const scopeFields = ["modules", "productLines", "actions"];
const maximumReasonLength = 199;
const trackedPrefixes = new Set();

function defaultDecisionRoot() {
  const local = join(repoRoot, "harness", "decisions");
  if (existsSync(local)) return local;
  const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  return join(dirname(commonDir), "harness", "decisions");
}

function scopeRecord(scope) {
  return {
    modules: scope.modules,
    productLines: scope.productLines,
    actions: scope.actions ?? [],
  };
}

function isScope(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every((field) => scopeFields.includes(field)) &&
    Array.isArray(value.modules) &&
    Array.isArray(value.productLines) &&
    scopeFields.every(
      (field) =>
        (field === "actions" && value[field] === undefined) ||
        (Array.isArray(value[field]) &&
          value[field].every((item) => typeof item === "string" && item.trim() === item && item.length > 0)),
    )
  );
}

function trackedPathExists(path) {
  if (!trackedPrefixes.has(path)) return false;
  let normalized;
  try {
    normalized = normalizeRelativeDocumentPath(path);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return false;
  }
  if (normalized !== path) return false;
  const target = resolve(repoRoot, path);
  return existsSync(target) && relative(repoRoot, realpathSync(target)).split(sep).join("/") === path;
}

function readDecision(file) {
  const frontmatter = readFrontmatter(readFileSync(file, "utf8"));
  if (!frontmatter || readScalar(frontmatter, "schema") !== "decision-package/v1")
    throw new Error(`${file}: expected decision-package/v1 frontmatter.`);
  const scalar = (field) => readScalar(frontmatter, field, { required: true });
  const decisionId = scalar("decision_id"),
    state = scalar("state"),
    decisionClass = scalar("decisionClass"),
    workspaceRevision = Number(scalar("workspaceRevision")),
    appliesTo = JSON.parse(scalar("applies_to")),
    proposer = JSON.parse(scalar("proposer"))?.principal?.personId;
  if (
    !/^dec_[A-Za-z0-9_-]+$/u.test(decisionId) ||
    !decisionStates.includes(state) ||
    !["ordinary", "standing_policy"].includes(decisionClass) ||
    !Number.isSafeInteger(workspaceRevision) ||
    workspaceRevision < 0 ||
    !isScope(appliesTo) ||
    typeof proposer !== "string" ||
    !proposer
  )
    throw new Error(`${file}: invalid Decision identity, revision or scope.`);
  return { decisionId, state, decisionClass, workspaceRevision, proposer, appliesTo: scopeRecord(appliesTo) };
}

function scanDecisionPackages(root) {
  const records = new Map();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(root, entry.name, "decision.md");
    if (!existsSync(file)) continue;
    const decision = readDecision(file);
    if (records.has(decision.decisionId)) throw new Error(`${file}: duplicate decision ID ${decision.decisionId}.`);
    records.set(decision.decisionId, decision);
  }
  if (!records.size) throw new Error(`No decision.md packages found under ${root}.`);
  return records;
}

function scopeCounts(decisions) {
  const standing = decisions.filter((row) => row.decisionClass === "standing_policy");
  const ordinary = decisions.filter((row) => row.decisionClass === "ordinary");
  const modules = (row) => row.appliesTo.modules;
  const bare = (path) => !path.includes("/") && !trackedPathExists(path);
  const withModule = (predicate) => standing.filter((row) => modules(row).some(predicate)).length;
  return {
    inEffect: decisions.length,
    standingPolicy: standing.length,
    ordinary: ordinary.length,
    standingPolicyUnscoped: standing.filter((row) => !decisionScopeHasBindings(row.appliesTo)).length,
    standingPolicyOnlySingleSegmentModules: standing.filter(
      (row) => modules(row).length && modules(row).every((path) => !path.includes("/")),
    ).length,
    standingPolicyWithNestedModules: withModule((path) => path.includes("/")),
    standingPolicyWithBareModules: withModule(bare),
    standingPolicyBareModuleValues: standing.flatMap(modules).filter(bare).length,
    standingPolicyWithRepositoryPaths: withModule(trackedPathExists),
    standingPolicyWithMissingPaths: withModule((path) => path.includes("/") && !trackedPathExists(path)),
    standingPolicyWithActions: standing.filter((row) => row.appliesTo.actions.length > 0).length,
    ordinaryUnscoped: ordinary.filter((row) => !decisionScopeHasBindings(row.appliesTo)).length,
  };
}

function audit(records) {
  const effective = [...records.values()].filter((row) => row.state === "in_effect");
  const groups = Map.groupBy(effective, (row) => row.proposer);
  const byProposer = Object.fromEntries([...groups.keys()].sort().map((id) => [id, scopeCounts(groups.get(id))]));
  return {
    schema: "decision-standing-policy-audit/v1",
    packagesScanned: records.size,
    ...scopeCounts(effective),
    byProposer,
  };
}

function sameScope(left, right) {
  return JSON.stringify(scopeRecord(left)) === JSON.stringify(scopeRecord(right));
}

function entryIssues(entry, live) {
  if (!live || entry.proposer !== live.proposer || entry.decisionClass !== live.decisionClass)
    return "Decision, proposer or class does not match the source cut";
  if (
    !Number.isSafeInteger(entry.workspaceRevision) ||
    entry.workspaceRevision < 0 ||
    entry.workspaceRevision > live.workspaceRevision ||
    !isScope(entry.currentAppliesTo) ||
    !sameScope(entry.currentAppliesTo, live.appliesTo)
  )
    return "current scope or source revision does not match the scanned Decision";
  const target = entry.targetAppliesTo;
  if (!isScope(target)) return "targetAppliesTo must contain modules, productLines and optional actions";
  if (scopeFields.some((field) => new Set(target[field]).size !== (target[field]?.length ?? 0)))
    return "targetAppliesTo contains duplicate bindings";
  const invalidModule = target.modules.find((path) => !trackedPathExists(path));
  if (invalidModule !== undefined) return `invalid repository module path ${JSON.stringify(invalidModule)}`;
  if (target.actions?.some((action) => action !== action.toLowerCase() || /[\s\0]/u.test(action)))
    return "action bindings must use the lowercase action index key";
  if (typeof entry.reason !== "string" || !entry.reason.trim() || [...entry.reason].length > maximumReasonLength)
    return "reason must be 1..199 characters";
  const changedScope = !sameScope(target, live.appliesTo);
  switch (entry.classification) {
    case "keep_standing_policy":
      if (live.decisionClass === "standing_policy" && decisionScopeHasBindings(target) && !changedScope) return null;
      break;
    case "repair_scope":
      if (live.decisionClass === "standing_policy" && changedScope && decisionScopeHasBindings(target)) return null;
      break;
    case "keep_ordinary":
      if (live.decisionClass === "ordinary") return null;
      break;
    case "promote_standing_policy":
      if (live.decisionClass === "ordinary" && decisionScopeHasBindings(target)) return null;
      break;
    case "retire":
      if (live.decisionClass === "ordinary" && !decisionScopeHasBindings(target)) return null;
      break;
  }
  return `invalid ${JSON.stringify(entry.classification)} proposal for ${live.decisionClass}`;
}

function manifestIssues(manifest, records) {
  if (manifest?.schema !== manifestSchema || !Array.isArray(manifest.entries))
    throw new Error(`Expected a ${manifestSchema} JSON object with entries.`);
  let missing = new Map([...records].filter(([, row]) => row.state === "in_effect"));
  const errors = [];
  for (const entry of manifest.entries) {
    const id = entry?.decisionId;
    if (!missing.has(id)) {
      errors.push(`Unexpected or duplicate in_effect Decision: ${JSON.stringify(id)}.`);
      continue;
    }
    const error = entryIssues(entry, missing.get(id));
    if (error) errors.push(`${id}: ${error}.`);
    missing = new Map([...missing].filter(([missingId]) => missingId !== id));
  }
  for (const id of [...missing.keys()].sort()) errors.push(`Missing in_effect Decision: ${id}.`);
  return { schema: "decision-standing-policy-manifest-validation/v1", checked: manifest.entries.length, errors };
}

function shellQuote(value) {
  return "'" + String(value).replaceAll("'", "'\"'\"'") + "'";
}

function batchRow(entry) {
  const { decisionId, decisionClass, classification, currentAppliesTo, targetAppliesTo, reason } = entry;
  const retire = classification === "retire";
  const argv = retire ? ["transition", "outcome_retired", decisionId] : ["amend", decisionId, "--reason", reason];
  if (classification === "promote_standing_policy") argv.push("--standing-policy");
  if (!retire && !sameScope(targetAppliesTo, entry.currentAppliesTo))
    argv.push("--set", `applies_to:${JSON.stringify(targetAppliesTo)}`);
  const target = retire ? null : scopeRecord(targetAppliesTo);
  const expectedClass = classification === "promote_standing_policy" ? "standing_policy" : decisionClass;
  return [
    "run_decision",
    decisionId,
    JSON.stringify(currentAppliesTo),
    decisionClass,
    expectedClass,
    JSON.stringify(target),
    ...argv,
  ]
    .map(shellQuote)
    .join(" ");
}

function emitCommands(entries, proposer) {
  const rows = entries
    .filter(
      (entry) =>
        entry.proposer === proposer &&
        (entry.classification === "retire" ||
          entry.classification === "promote_standing_policy" ||
          !sameScope(entry.targetAppliesTo, entry.currentAppliesTo)),
    )
    .sort((left, right) => (left.decisionId < right.decisionId ? -1 : Number(left.decisionId > right.decisionId)));
  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "# Run in the owning repository using the authenticated proposer session.",
    "# Default: review current Decisions and preview each change. --apply also previews, then writes.",
    `proposer=${shellQuote(proposer)}`,
    "if [[ $# -gt 1 || ${1:---dry-run} != --dry-run && ${1:---dry-run} != --apply ]]; then",
    '  echo "Usage: $0 [--dry-run|--apply]" >&2',
    "  exit 2",
    "fi",
    "consent_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)",
    "run_decision() {",
    "  local id=$1 expected_scope=$2 expected_class=$3 target_class=$4 target_scope=$5 status",
    "  shift 5",
    '  status=$(ha decision show "$id" --json | node -e \'',
    'const { readFileSync } = require("node:fs");',
    "const [id, proposer, expectedScope, expectedClass, targetClass, json] = process.argv.slice(1);",
    'const receipt = JSON.parse(readFileSync(0, "utf8"));',
    "const decision = receipt.ok && JSON.parse(receipt.evidence).decision;",
    "if (decision?.decisionId !== id || decision.proposer?.principal?.personId !== proposer)",
    '  throw new Error(id + ": Decision or proposer changed");',
    "const expected = JSON.parse(expectedScope);",
    "const target = JSON.parse(json);",
    "const scope = decision.appliesTo;",
    'const alreadyApplied = target === null ? decision.state === "outcome_retired" :',
    '  decision.state === "in_effect" && decision.decisionClass === targetClass &&',
    '  ["modules", "productLines", "actions"].every((key) => JSON.stringify(scope[key] ?? []) === JSON.stringify(target[key]));',
    'const sourceMatches = decision.decisionClass === expectedClass && ["modules", "productLines", "actions"].every((key) => JSON.stringify(scope[key] ?? []) === JSON.stringify(expected[key] ?? []));',
    "if (!alreadyApplied && !sourceMatches)",
    '  throw new Error(id + ": Decision class or scope changed since review");',
    'if (!alreadyApplied && decision.state !== "in_effect")',
    '  throw new Error(id + ": Decision state changed since review. Regenerate the batch.");',
    'process.stdout.write(alreadyApplied ? "applied" : "pending");',
    `' "$id" "$proposer" "$expected_scope" "$expected_class" "$target_class" "$target_scope") || return $?`,
    "  if [[ $status == applied ]]; then",
    '    printf "%s already at target\\n" "$id"',
    "    return",
    "  fi",
    "  if [[ $1 == amend ]]; then",
    '    set -- "$@" --consent-by "$proposer" --consent-at "$consent_at" --consent-channel cli',
    "  fi",
    '  if [[ $mode == --dry-run ]]; then set -- "$@" --dry-run; fi',
    '  ha decision "$@" --json | node -e \'',
    'const { readFileSync } = require("node:fs");',
    "const [id, proposer, mode] = process.argv.slice(1);",
    'const raw = readFileSync(0, "utf8");',
    "process.stdout.write(raw);",
    "const receipt = JSON.parse(raw);",
    'if (!receipt.ok) throw new Error(id + ": " + (receipt.code ?? receipt.outcome));',
    'if (mode === "--dry-run") {',
    "  const preview = JSON.parse(receipt.evidence);",
    '  if (receipt.outcome !== "pending" || preview.schema !== "decision-write-preview/v1" || preview.decisionId !== id ||',
    "      preview.dryRun !== true || receipt.authorizationDecision?.actor?.principal?.personId !== proposer)",
    '    throw new Error(id + ": Expected a Decision preview from the authenticated proposer.");',
    '} else if (receipt.outcome !== "applied" || receipt.proof?.durable !== true) {',
    '  throw new Error(id + ": Expected a durable applied receipt.");',
    "}",
    `' "$id" "$proposer" "$mode"`,
    "}",
    "run_batch() {",
    "  local mode=$1",
    "  :",
    ...rows.map((entry) => `  ${batchRow(entry)}`),
    "}",
    "run_batch --dry-run",
    "if [[ ${1:---dry-run} == --apply ]]; then run_batch --apply; fi",
    "",
  ].join("\n");
}

function main() {
  const { values } = parseArgs({
    options: {
      audit: { type: "boolean" },
      "validate-manifest": { type: "string" },
      "emit-commands": { type: "string" },
      proposer: { type: "string" },
      root: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(
      "Usage: decision-standing-policy-triage.mjs [--root <decisions-directory>] " +
        "(--audit | --validate-manifest <manifest> | --emit-commands <manifest> --proposer <personId>)",
    );
    return;
  }
  const validation = values["validate-manifest"],
    emit = values["emit-commands"],
    proposer = values.proposer;
  if ([values.audit, validation, emit].filter(Boolean).length !== 1 || Boolean(emit) !== Boolean(proposer))
    throw new Error("Select one mode. --emit-commands requires --proposer. Use --help for usage.");
  const records = scanDecisionPackages(values.root ?? defaultDecisionRoot());
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" });
  for (const path of tracked.split("\0").filter(Boolean)) {
    const segments = path.split("/");
    for (let index = 1; index <= segments.length; index++) trackedPrefixes.add(segments.slice(0, index).join("/"));
  }
  if (values.audit) {
    console.log(JSON.stringify(audit(records), null, 2));
    return;
  }
  const manifest = JSON.parse(readFileSync(validation ?? emit, "utf8"));
  const result = manifestIssues(manifest, records);
  if (validation || result.errors.length) console.log(JSON.stringify(result, null, 2));
  if (result.errors.length) {
    process.exitCode = 1;
    return;
  }
  if (emit) {
    if (!manifest.entries.some((row) => row.proposer === proposer))
      throw new Error(`Unknown manifest proposer: ${proposer}.`);
    console.log(emitCommands(manifest.entries, proposer));
  }
}

main();
