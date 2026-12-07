import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { listWorktreeFiles } from "./gates/git.mjs";
import { parseSharedSourceFile, readTextCachedSync } from "./gates/shared-scan-context.mjs";

const pureKernelProtocolLeaves = [
  // dec_89D06D7360CBEC09795F7B12EC/CH3: checked data-only projection, with no runtime domain imports.
  "packages/kernel/src/domain/action-execution-class.generated.ts",
  // dec_7E44897ECDCAEF2B92EC66A260/CH1: shared defaults, with no runtime imports.
  "packages/kernel/src/domain/cli-operational-policy.ts",
  // Split policy leaves remain pure runtime data reachable through the compatibility barrel.
  "packages/kernel/src/domain/cli-operational-policy/cli-policy.ts",
  "packages/kernel/src/domain/cli-operational-policy/daemon-ontology-policy.ts",
  "packages/kernel/src/domain/cli-operational-policy/daemon-protocol-policy.ts",
  "packages/kernel/src/domain/cli-operational-policy/daemon-runtime-policy.ts",
  "packages/kernel/src/domain/cli-operational-policy/dossier-policy.ts",
  "packages/kernel/src/domain/contract-validation.ts",
  "packages/kernel/src/domain/lifecycle-status.ts",
  "packages/kernel/src/domain/query-payload-validation.ts",
  "packages/kernel/src/domain/receipt-acceptance.ts",
  "packages/kernel/src/domain/relation-state.ts",
  "packages/kernel/src/domain/timestamp.ts",
  "packages/kernel/src/domain/peer-action-contract.ts",
  "packages/kernel/src/domain/todo-action-contract.ts",
];
const allowedStaticGraph = new Set([
  ...pureKernelProtocolLeaves,
  "packages/daemon/src/runtime-engine/runtime-constants.ts",
  "packages/daemon/src/daemon-host/runtime-relay-target.ts",
  "packages/daemon/src/runtime-engine/json-helpers.ts",
  "packages/daemon/src/daemon-host/offline-storage-command.ts",
  "packages/daemon/src/daemon-host/client/local-daemon-target.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol.contract.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-fleet-validation.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-provider.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-ci.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-agent.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-assignment.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-decision-lifecycle.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-decision-relations.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-doc-fact.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-event.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-people.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-relation.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-runtime-config.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-runtime-fleet.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-task-surface.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-task.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-peer.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-todo.ts",
  "packages/daemon/src/daemon-host/protocol/todo-action-routes.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-action-routes.ts",
  "packages/daemon/src/daemon-host/protocol/entity-action-routes.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-read-routes.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-results.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-identifiers.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-observe-tail-read.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-rpc-validation.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-schema-ids.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-schema-registry.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-validate-entities.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-validate-projections.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-validate-relation-query.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-validate-results.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-validate-task.ts",
  "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
  "packages/daemon/src/daemon-host/protocol/json-rpc-types.ts",
  "packages/daemon/src/daemon-host/protocol/schedule-runs-contract.ts",
  "packages/preset/src/preset-command-contract.ts",
  "packages/preset/src/settings-field-projection.generated.ts",
  "packages/preset/src/task-action-projection.generated.ts",
  "packages/preset/src/task-create-projection.generated.ts",
]);

export function checkCliStructure(root = process.cwd()) {
  const violations = [];
  const relative = (file) => path.relative(root, file).split(path.sep).join("/");
  const readSource = (file) => readTextCachedSync(path.join(root, file));
  const parseTypeScript = (file) => parseSharedSourceFile(file, readSource(file), ts.ScriptKind.TS);

  const readWorkspacePackages = (relativeDir = "packages") => {
    const result = new Map();
    for (const manifestPath of listWorktreeFiles(root, [relativeDir]).filter((file) =>
      file.endsWith("/package.json"),
    )) {
      const manifest = JSON.parse(readTextCachedSync(path.join(root, manifestPath)));
      if (typeof manifest.name === "string")
        result.set(manifest.name, {
          directory: manifestPath.slice(0, -"/package.json".length),
          exports: manifest.exports,
        });
    }
    return result;
  };

  const cliFiles = listWorktreeFiles(root, ["packages/cli/src"]).filter(
    (file) => file.endsWith(".ts") && !file.endsWith(".d.ts"),
  );
  const workspacePackages = readWorkspacePackages();
  const workspacePackageName = (specifier) => {
    const match = /^(@[^/]+\/[^/]+)(?:\/|$)/u.exec(specifier);
    return match && workspacePackages.has(match[1]) ? match[1] : null;
  };
  const resolveWorkspaceExport = (packageName, suffix) => {
    const workspacePackage = workspacePackages.get(packageName);
    if (!workspacePackage) return null;
    const subpath = suffix === "" ? "." : `.${suffix}`;
    const exports = workspacePackage.exports;
    const target =
      typeof exports === "string" || !exports || !Object.keys(exports).some((key) => key.startsWith("."))
        ? subpath === "."
          ? exportTarget(exports)
          : null
        : exportMapTarget(exports, subpath);
    return target?.startsWith("./") ? path.resolve(root, workspacePackage.directory, target) : null;
  };
  const resolveSourceImport = (fromFile, specifier) => {
    const packageName = workspacePackageName(specifier);
    const absolute = packageName
      ? resolveWorkspaceExport(packageName, specifier.slice(packageName.length))
      : path.resolve(root, path.dirname(fromFile), specifier);
    if (absolute === null) return null;
    const candidates = [absolute, absolute.replace(/\.js$/u, ".ts"), absolute.replace(/\.mjs$/u, ".mts")];
    const match = candidates.find((candidate) => existsSync(candidate));
    return match ? relative(match) : null;
  };

  checkFileLines(cliFiles, 700, "CLI source file", readSource, violations);
  checkFunctions(cliFiles, { maxLines: 220, maxBranches: 40 }, parseTypeScript, violations);
  checkThinCliSurface(readSource, parseTypeScript, violations);
  checkDistStaticImportGraph(parseTypeScript, workspacePackageName, resolveSourceImport, violations);
  checkDaemonTransportImportGraph(parseTypeScript, workspacePackageName, resolveSourceImport, violations);
  return violations;
}

export function main() {
  const violations = checkCliStructure();
  if (violations.length > 0) {
    console.error(violations.join("\n"));
    return 1;
  }
  console.log("CLI structure check passed.");
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}

function checkThinCliSurface(readSource, parseTypeScript, violations) {
  const packageJson = JSON.parse(readSource("packages/cli/package.json"));
  const entry = "dist/cli/src/index.js";
  if (packageJson.bin?.ha !== entry || packageJson.bin?.["harness-anything"] !== entry) {
    violations.push(`packages/cli/package.json: both bins must use the thin dist entry ${entry}`);
  }
  const entrySource = parseTypeScript("packages/cli/src/index.ts"),
    imports = runtimeImports(entrySource);
  const direct = new Set(imports.static.map((candidate) => candidate.specifier));
  for (const required of ["./cli/thin-command.ts", "./daemon/client.ts"]) {
    if (!direct.has(required))
      violations.push(`packages/cli/src/index.ts: thin entry must directly import ${required}`);
  }
  if (
    ![...entrySource.statements].some(
      (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "emit",
    )
  ) {
    violations.push("packages/cli/src/index.ts: thin entry must own the render function emit");
  }
  const dynamic = imports.dynamic.map((candidate) => candidate.specifier).sort();
  const expectedDynamic = ["./daemon/control.ts"];
  if (JSON.stringify(dynamic) !== JSON.stringify(expectedDynamic)) {
    violations.push("packages/cli/src/index.ts: daemon control must be the only dynamic entry module");
  }
}

function checkDistStaticImportGraph(parseTypeScript, workspacePackageName, resolveSourceImport, violations) {
  const pending = ["packages/cli/src/index.ts"],
    visited = new Set();
  while (pending.length > 0) {
    const file = pending.shift();
    if (!file || visited.has(file)) continue;
    visited.add(file);
    if (!isCliProductionFile(file) && !allowedStaticGraph.has(file)) {
      const detail =
        file === "packages/kernel/src/index.ts"
          ? "kernel public barrel"
          : file.startsWith("packages/kernel/src/domain/")
            ? "kernel domain module"
            : "module is outside the thin CLI cross-package graph boundary";
      violations.push(`dist static import graph reached ${detail}: ${file}`);
      continue;
    }
    for (const candidate of runtimeImports(parseTypeScript(file)).static) {
      if (candidate.specifier.startsWith("node:")) continue;
      if (!candidate.specifier.startsWith(".") && !workspacePackageName(candidate.specifier)) {
        violations.push(`dist static import graph reached external package ${candidate.specifier} from ${file}`);
        continue;
      }
      const resolved = resolveSourceImport(file, candidate.specifier);
      if (resolved === null)
        violations.push(`dist static import graph cannot resolve ${candidate.specifier} from ${file}`);
      else pending.push(resolved);
    }
  }
}

function isCliProductionFile(file) {
  return file.startsWith("packages/cli/src/");
}

// The line client is the one daemon transport module the thin entry reaches by dynamic import on
// every daemon command (runCommandThroughDaemon awaits it), so its own static module graph rides
// the critical path of every CLI→daemon invocation while sitting outside the entry's static graph
// that checkDistStaticImportGraph bounds. Unbounded, one kernel barrel import there loaded the
// whole kernel (with its effect dependency) per invocation — ~250ms of module load per daemon
// command that the paired-round latency gate read as a write-path regression (10.088x on CI, fact
// F-FB7D48A6), because lint forces kernel imports through exactly that barrel. The allowlist is
// the transitive runtime graph of the transport itself: only the enumerated pure kernel leaves
// are admitted, never the barrel or other dependencies. A type-only barrel import stays legal (it is erased), which is why this
// walks runtime imports.
function checkDaemonTransportImportGraph(parseTypeScript, workspacePackageName, resolveSourceImport, violations) {
  const allowed = new Set([
    "packages/daemon/src/daemon-host/client/local-json-rpc-client.ts",
    // Exact release hello reads its own marker; source runs use the same existing git reader.
    // All three are Node-only leaves: the kernel/lifecycle graph remains forbidden here.
    "packages/daemon/src/daemon-host/client/daemon-hello.ts",
    "packages/daemon/src/daemon-host/build-identity.ts",
    "packages/daemon/src/runtime-engine/process-text.ts",
    "packages/daemon/src/daemon-host/client/local-daemon-target.ts",
    "packages/daemon/src/daemon-host/runtime-relay-target.ts",
    "packages/daemon/src/runtime-engine/json-helpers.ts",
    "packages/daemon/src/daemon-host/protocol/version.ts",
    "packages/daemon/src/daemon-host/protocol/json-rpc-types.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol.contract.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-provider.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-ci.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-agent.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-assignment.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-decision-lifecycle.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-decision-relations.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-doc-fact.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-event.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-people.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-relation.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-runtime-config.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-runtime-fleet.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-task-surface.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-task.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-peer.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands-todo.ts",
    ...pureKernelProtocolLeaves,
    "packages/daemon/src/daemon-host/protocol/todo-action-routes.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-action-routes.ts",
    "packages/daemon/src/daemon-host/protocol/entity-action-routes.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-read-routes.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-results.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-identifiers.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-observe-tail-read.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-rpc-validation.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-schema-ids.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-schema-registry.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-validate-entities.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-validate-projections.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-validate-relation-query.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-validate-results.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-validate-task.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    "packages/preset/src/preset-command-contract.ts",
    "packages/preset/src/settings-field-projection.generated.ts",
    "packages/preset/src/task-action-projection.generated.ts",
    "packages/preset/src/task-create-projection.generated.ts",
  ]);
  const pending = ["packages/daemon/src/daemon-host/client/local-json-rpc-client.ts"],
    visited = new Set();
  while (pending.length > 0) {
    const file = pending.shift();
    if (!file || visited.has(file)) continue;
    visited.add(file);
    if (!allowed.has(file)) {
      const detail =
        file === "packages/kernel/src/index.ts"
          ? "kernel public barrel"
          : "module is outside the daemon transport allowlist";
      violations.push(`daemon transport import graph reached ${detail}: ${file}`);
      continue;
    }
    for (const candidate of runtimeImports(parseTypeScript(file)).static) {
      if (candidate.specifier.startsWith("node:")) continue;
      if (!candidate.specifier.startsWith(".") && !workspacePackageName(candidate.specifier)) {
        violations.push(`daemon transport import graph reached external package ${candidate.specifier} from ${file}`);
        continue;
      }
      const resolved = resolveSourceImport(file, candidate.specifier);
      if (resolved === null)
        violations.push(`daemon transport import graph cannot resolve ${candidate.specifier} from ${file}`);
      else pending.push(resolved);
    }
  }
}

function runtimeImports(sourceFile) {
  const result = { static: [], dynamic: [] };
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && runtimeImportDeclaration(statement)) {
      result.static.push({ specifier: statement.moduleSpecifier.text });
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && !statement.isTypeOnly) {
      result.static.push({ specifier: statement.moduleSpecifier.text });
    }
  }
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      result.dynamic.push({ specifier: node.arguments[0].text });
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return result;
}

function runtimeImportDeclaration(statement) {
  const clause = statement.importClause;
  if (!clause || clause.isTypeOnly) return clause === undefined;
  if (clause.name) return true;
  return (
    !clause.namedBindings ||
    !ts.isNamedImports(clause.namedBindings) ||
    clause.namedBindings.elements.some((element) => !element.isTypeOnly)
  );
}

function exportMapTarget(exports, subpath) {
  if (Object.hasOwn(exports, subpath)) return exportTarget(exports[subpath]);
  for (const [key, value] of Object.entries(exports)) {
    const wildcard = key.indexOf("*");
    if (wildcard === -1 || !subpath.startsWith(key.slice(0, wildcard)) || !subpath.endsWith(key.slice(wildcard + 1))) {
      continue;
    }
    const replacement = subpath.slice(wildcard, subpath.length - (key.length - wildcard - 1));
    const target = exportTarget(value);
    if (target) return target.replace("*", replacement);
  }
  return null;
}

function exportTarget(value) {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return exportTarget(value.default ?? value.import ?? value.types);
}

function checkFileLines(files, limit, label, readSource, violations) {
  for (const file of files) {
    const count = readSource(file).split(/\r?\n/u).length;
    if (count > limit) violations.push(`${file}: ${count} lines exceeds ${label} max ${limit}`);
  }
}

function checkFunctions(files, limits, parseTypeScript, violations) {
  for (const file of files) {
    const sourceFile = parseTypeScript(file);
    function visit(node) {
      const name = functionName(node);
      if (name) {
        const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        const lines = end - start + 1,
          branches = countBranches(node.getText(sourceFile));
        if (lines > limits.maxLines)
          violations.push(`${file}:${start}: function ${name} has ${lines} lines; max ${limits.maxLines}`);
        if (branches > limits.maxBranches)
          violations.push(
            `${file}:${start}: function ${name} has ${branches} branch markers; max ${limits.maxBranches}`,
          );
      }
      ts.forEachChild(node, visit);
    }
    visit(sourceFile);
  }
}

function functionName(node) {
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
  if (
    (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) &&
    ts.isVariableDeclaration(node.parent) &&
    ts.isIdentifier(node.parent.name)
  )
    return node.parent.name.text;
  if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) return node.name.text;
  return undefined;
}

function countBranches(body) {
  return (body.match(/\b(?:if|for|while|case|catch|switch)\b/gu)?.length ?? 0) + (body.match(/\?/gu)?.length ?? 0);
}
