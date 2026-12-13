import { existsSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { OntologyVerifyContext } from "./context.ts";

const legacyProductionPath =
  /^(?:packages\/(?:kernel|storage)\/src\/(?:ports\/(?:artifact-store-writer|current-session-probe|lifecycle-engine|lock-registry|write-coordinator)\.ts|store\/(?:content-addressed-blob-store|daemon-runtime(?:-queue)?|ledger-materializer|local-lock-registry|write-journal[^/]*)\.ts|write-coordination\/)|packages\/cli\/src\/daemon\/(?:command-service|doc-sync-service|queued-write-coordinator)\.ts|packages\/application\/src\/(?:current-session-probe|decision-write-service|doc-sync|fact-write-service|provenance-binding|provenance-session-exporter|runtime-event-ledger-service|runtime-session-logs|session-entity-reader|task-write-route-policy)\.ts)$/u;
const coordinatedCommitAuthorities = Object.freeze([
  { functionName: "prepareCommit", primitive: "gitObjects.importCommit(" },
  { functionName: "finalizeRefs", primitive: "gitObjects.updateRefs(" },
]);
const cliDataModuleSpecifier = "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
const declarationPath = "packages/kernel/src/domain/action-declaration.ts";

const mutatingFs = new Set([
  "appendFile",
  "appendFileSync",
  "copyFile",
  "copyFileSync",
  "cp",
  "cpSync",
  "fsyncSync",
  "mkdir",
  "mkdirSync",
  "open",
  "openSync",
  "rename",
  "renameSync",
  "rm",
  "rmSync",
  "symlink",
  "symlinkSync",
  "truncate",
  "truncateSync",
  "unlink",
  "unlinkSync",
  "write",
  "writeFile",
  "writeFileSync",
  "writeSync",
]);

function readOpt(ctx: OntologyVerifyContext, rel: string, violations: string[], reportMissing = true): string {
  if (!existsSync(path.join(ctx.rootDir, rel))) {
    if (reportMissing) violations.push(`${rel}: required W3 authority file is missing`);
    return "";
  }
  return ctx.readText(rel);
}

function declaresFunction(body: string, fnName: string): boolean {
  return new RegExp(`(?:^|\\n)(?:export\\s+)?function\\s+${fnName}\\s*\\(`, "u").test(body);
}

function functionBody(body: string, fnName: string): string | null {
  const declaration = new RegExp(`(?:^|\\n)(?:export\\s+)?function\\s+${fnName}\\s*\\(`, "u").exec(body);
  if (declaration === null) return null;
  const start = body.indexOf("{", declaration.index + declaration[0].length);
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < body.length; i += 1) {
    if (body[i] === "{") depth += 1;
    else if (body[i] === "}" && --depth === 0) return body.slice(start, i + 1);
  }
  return null;
}

function occurrences(body: string, token: string): number {
  return body.split(token).length - 1;
}

function isDomainModuleImport(specifier: string): boolean {
  return (
    (specifier !== cliDataModuleSpecifier && /^@harness-anything\/(?:kernel|application)(?:\/|$)/u.test(specifier)) ||
    /(?:^|\/)(?:kernel|application)\/src(?:\/|$)/u.test(specifier)
  );
}

export function findW3WriteAuthorityViolationsWithContext(ctx: OntologyVerifyContext): string[] {
  const violations: string[] = [];
  const files = ctx.listFiles(["packages"]);
  for (const file of files.filter((c) => legacyProductionPath.test(c))) {
    violations.push(`${file}: W3-retired production write path must not exist`);
  }
  const cellPath = "packages/daemon/src/daemon-host/repo-cell.ts";
  const storePath = "packages/storage/src/store/task-event-store.ts";
  const publisherPath = "packages/storage/src/store/task-event-store-git-refs.ts";
  const servicePath = "packages/application/src/task-lifecycle-service.ts";
  const cell = readOpt(ctx, cellPath, violations);
  const store = readOpt(ctx, storePath, violations);
  const service = readOpt(ctx, servicePath, violations);
  const publisherExists = existsSync(path.join(ctx.rootDir, publisherPath));
  const publisher = publisherExists ? readOpt(ctx, publisherPath, violations) : "";
  const splitPublisherLayout = publisherExists || store.includes("Public compatibility façade");

  for (const token of ["makeTaskEventStore", "makeTaskLifecycleService", "eventStore: store", "tail.then"]) {
    if (!cell.includes(token)) violations.push(`${cellPath}: missing RepoCell authority token ${token}`);
  }
  if (!store.includes("CANONICAL_EVENT_REF")) {
    violations.push(`${storePath}: missing object/ref publication token CANONICAL_EVENT_REF`);
  }
  const tsFiles = files.filter((f) => f.endsWith(".ts"));
  const textByTsFile = new Map(tsFiles.map((f) => [f, ctx.readText(f)]));
  if (splitPublisherLayout) {
    if (!publisherExists) violations.push(`${publisherPath}: required W3 authority file is missing`);
    for (const authority of coordinatedCommitAuthorities) {
      const declarations = tsFiles.filter(
        (f) =>
          textByTsFile.get(f)!.includes(authority.functionName) &&
          declaresFunction(textByTsFile.get(f)!, authority.functionName),
      );
      if (declarations.length !== 1 || declarations[0] !== publisherPath) {
        violations.push(
          `${authority.functionName} coordinated-commit authority must be declared exactly in ${publisherPath}; found ${declarations.join(", ") || "none"}`,
        );
        continue;
      }
      const body = functionBody(publisher, authority.functionName);
      if (body === null || occurrences(body, authority.primitive) !== 1) {
        violations.push(`${publisherPath}: ${authority.functionName} must execute ${authority.primitive} exactly once`);
      }
      const primitiveFiles = tsFiles.filter((f) => textByTsFile.get(f)!.includes(authority.primitive));
      const totalCalls = primitiveFiles.reduce(
        (tot, f) => tot + occurrences(textByTsFile.get(f)!, authority.primitive),
        0,
      );
      if (primitiveFiles.length !== 1 || primitiveFiles[0] !== publisherPath || totalCalls !== 1) {
        violations.push(
          `${authority.primitive} coordinated-commit primitive must belong only to ${authority.functionName} in ${publisherPath}`,
        );
      }
    }
  } else {
    for (const { functionName: fn } of coordinatedCommitAuthorities) {
      if (!store.includes(`${fn}(`)) violations.push(`${storePath}: missing legacy coordinated-commit function ${fn}`);
    }
  }
  const publisherSurface = splitPublisherLayout ? publisher : store;
  const publisherSurfacePath = splitPublisherLayout ? publisherPath : storePath;
  for (const token of ["update-index", "checkout", "reset", "restore"]) {
    if (publisherSurface.includes(token))
      violations.push(`${publisherSurfacePath}: object/ref publisher must not expose ${token}`);
  }
  if (!service.includes("eventStore.append")) {
    violations.push(`${servicePath}: lifecycle service must publish only through its eventStore port`);
  }
  const consumers = tsFiles
    .filter((f) => !f.includes("/test/"))
    .filter((f) => /(?<!function\s)\bmakeTaskEventStore\s*\(/u.test(textByTsFile.get(f)!));
  if (consumers.length !== 1 || consumers[0] !== cellPath) {
    violations.push(
      `makeTaskEventStore production consumers must be exactly ${cellPath}; found ${consumers.join(", ") || "none"}`,
    );
  }
  for (const file of tsFiles.filter((c) => c.startsWith("packages/cli/src/"))) {
    const body = textByTsFile.get(file)!;
    const syntax = ctx.getSourceFile(file);
    const importedSpecifiers = syntax.statements
      .filter(
        (n) =>
          (ts.isImportDeclaration(n) && !n.importClause?.isTypeOnly) || (ts.isExportDeclaration(n) && !n.isTypeOnly),
      )
      .filter((n): n is ts.ImportDeclaration | ts.ExportDeclaration =>
        Boolean((n as any).moduleSpecifier && ts.isStringLiteral((n as any).moduleSpecifier)),
      )
      .map((n) => (n.moduleSpecifier as ts.StringLiteral).text);
    if (importedSpecifiers.some(isDomainModuleImport)) {
      violations.push(`${file}: thin CLI must not import kernel/application domain modules`);
    }
    if (/\b(?:writeFile|writeFileSync|appendFile|appendFileSync|renameSync|mkdirSync)\s*\(/u.test(body)) {
      violations.push(`${file}: thin CLI must not perform local writes`);
    }
  }
  return violations;
}

function sqliteConstructionArguments(body: string, openParenIndex: number): string | null {
  let depth = 1;
  let quote: string | null = null;
  for (let i = openParenIndex; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return body.slice(openParenIndex, i);
    }
  }
  return null;
}

export function hasWritableSqliteConstructionSite(body: string): boolean {
  for (const match of body.matchAll(/(?:new\s+DatabaseSync|SqliteClient\.make)\s*\(/gu)) {
    const args = sqliteConstructionArguments(body, match.index! + match[0].length);
    if (args !== null && !/readOnly:\s*true/u.test(args)) return true;
  }
  return false;
}

export function findWriteRoadRegistryViolationsWithContext(
  ctx: OntologyVerifyContext,
  registryRelative = "tools/write-road-registry.json",
  options: { skipW3WriteAuthority?: boolean } = {},
): string[] {
  const violations = options.skipW3WriteAuthority ? [] : findW3WriteAuthorityViolationsWithContext(ctx);
  if (!existsSync(path.join(ctx.rootDir, registryRelative))) {
    return [...violations, `${registryRelative}: missing registry file`];
  }
  let registry: any;
  try {
    registry = JSON.parse(ctx.readText(registryRelative));
  } catch (error: any) {
    return [...violations, `${registryRelative}: ${error instanceof Error ? error.message : String(error)}`];
  }
  if (registry.schema !== "harness-anything/write-road-registry/v2" || !Array.isArray(registry.rows)) {
    return [...violations, `${registryRelative}: expected write-road-registry/v2 rows`];
  }

  const roads: Record<string, string[]> = {
    "lifecycle.event-publication": [],
    "workspace.bootstrap": [],
    "daemon.runtime-control": [],
    "projection.sqlite": [],
    "fleet.edge-write": [
      "fleet.doc.submit/v1",
      "fleet.task.command/v1",
      "fleet.schedule.command/v1",
      "fleet.runtime.event/v1",
      "fleet.runtime.archive/v1",
      "fleet.upload.begin/v1",
      "fleet.upload.chunk/v1",
      "fleet.upload.finish/v1",
    ],
    "fleet.center-write": [
      "fleet.doc.submit/v1",
      "fleet.task.command/v1",
      "fleet.schedule.command/v1",
      "fleet.runtime.event/v1",
      "fleet.runtime.archive/v1",
      "fleet.upload.begin/v1",
      "fleet.upload.chunk/v1",
      "fleet.upload.finish/v1",
    ],
  };

  let declarations: any[];
  try {
    declarations = ctx.getClosureSnapshot().actions;
    if (!Array.isArray(declarations)) throw new Error("actionDeclarations must be exported as an array");
  } catch (error: any) {
    violations.push(`${declarationPath}: ${error instanceof Error ? error.message : String(error)}`);
    declarations = [];
  }
  for (const action of declarations) {
    if (action.writeRoad === undefined) continue;
    if (
      !Object.hasOwn(roads, action.writeRoad) ||
      action.writeRoad === "projection.sqlite" ||
      typeof action.kind !== "string"
    ) {
      violations.push(`${declarationPath}: invalid writeRoad action declaration`);
    } else {
      roads[action.writeRoad].push(action.kind);
    }
  }
  for (const [road, actions] of Object.entries(roads)) {
    if (road !== "projection.sqlite" && actions.length === 0)
      violations.push(`${declarationPath}: missing ${road} action declarations`);
    if (new Set(actions).size !== actions.length)
      violations.push(`${declarationPath}: duplicate ${road} action declarations`);
  }

  const ids = registry.rows.map((row: any) => row?.id);
  for (const id of Object.keys(roads)) {
    if (ids.filter((c: any) => c === id).length !== 1)
      violations.push(`${registryRelative}: row ${id} must occur exactly once`);
  }
  for (const row of registry.rows) {
    if (!Object.hasOwn(roads, row?.id)) {
      violations.push(`${registryRelative}: stale or unknown row ${String(row?.id)}`);
      continue;
    }
    if (JSON.stringify(row.actions ?? []) !== JSON.stringify(roads[row.id])) {
      violations.push(`${row.id}: actions must equal ${roads[row.id].join(",")}`);
    }
    if (!Array.isArray(row.evidence) || row.evidence.length === 0)
      violations.push(`${row.id}: evidence must be non-empty`);
    for (const file of row.evidence ?? []) {
      if (typeof file !== "string" || !existsSync(path.join(ctx.rootDir, file))) {
        violations.push(`${row.id}: missing evidence ${String(file)}`);
      }
    }
  }
  const lifecycle = registry.rows.find((r: any) => r.id === "lifecycle.event-publication");
  if (
    lifecycle?.authority !== "packages/daemon/src/daemon-host/repo-cell.ts" ||
    lifecycle?.store !== "packages/storage/src/store/task-event-store.ts" ||
    lifecycle?.leasePolicy !== "domain-contract"
  ) {
    violations.push(
      "lifecycle.event-publication: authority/store/leasePolicy must bind RepoCell -> task event store -> domain contract",
    );
  }
  const edge = registry.rows.find((r: any) => r.id === "fleet.edge-write");
  const center = registry.rows.find((r: any) => r.id === "fleet.center-write");
  if (edge?.authority !== "packages/daemon/src/daemon-host/fleet-edge-write.ts") {
    violations.push("fleet.edge-write: authority must be packages/daemon/src/daemon-host/fleet-edge-write.ts");
  }
  if (center?.authority !== "packages/daemon/src/daemon-host/fleet/center-listener.ts") {
    violations.push("fleet.center-write: authority must be packages/daemon/src/daemon-host/fleet/center-listener.ts");
  }
  const cliPath = "packages/cli/src/cli/thin-command.ts";
  const cli = existsSync(path.join(ctx.rootDir, cliPath)) ? ctx.readText(cliPath) : "";
  for (const action of roads["lifecycle.event-publication"]) {
    if (!cli.includes(`"${action}"`)) violations.push(`thin CLI is missing lifecycle action ${action}`);
  }

  const discovered = ctx
    .listFiles(["packages"])
    .filter((f) => f.includes("/src/") && f.endsWith(".ts"))
    .filter((f) => {
      const body = ctx.readText(f);
      const fsImports = [...body.matchAll(/import\s*\{([\s\S]*?)\}\s*from\s*["']node:fs(?:\/promises)?["']/gu)].flatMap(
        (m) => m[1].split(",").map((n) => n.trim().split(/\s+as\s+/u)[0]),
      );
      const fsWrite = fsImports.some((n) => mutatingFs.has(n));
      const gitWrite = /\b(?:execFileSync|spawnSync)\(\s*["']git["']/u.test(body);
      const sqliteWrite =
        /from\s*["'](?:node:sqlite|@effect\/sql-sqlite-node)["']/u.test(body) &&
        hasWritableSqliteConstructionSite(body);
      return fsWrite || gitWrite || sqliteWrite;
    })
    .sort();
  const declared = [...new Set<string>(registry.physicalWriteFiles ?? [])].sort();
  for (const file of discovered)
    if (!declared.includes(file)) violations.push(`${file}: physical write sink is not declared`);
  for (const file of declared)
    if (!discovered.includes(file)) violations.push(`${file}: stale physicalWriteFiles entry`);

  return violations;
}
