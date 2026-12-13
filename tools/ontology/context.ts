import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { scanOntologySourcesFast } from "./scan-cache.ts";
import { activeSharedScanContext } from "../gates/shared-scan-context.mjs";
import { listWorktreeFiles } from "../gates/git.mjs";
import {
  hydrateActionDeclarations,
  loadCatalogSnapshot,
  loadOntologyClosureSnapshot,
  loadStateAuthoritySnapshot,
} from "../gates/ontology-gate-lib.mjs";

export const CODE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;
export const TEST_OR_FIXTURE_RE =
  /(?:^|\/)(?:__fixtures__|fixtures|test|tests|test-support|e2e)\/|\.(?:test|spec|vitest)\.[cm]?[jt]sx?$/u;

export function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

export function inferredScriptKind(filePath: string): ts.ScriptKind {
  if (/\.tsx$/iu.test(filePath)) return ts.ScriptKind.TSX;
  if (/\.jsx$/iu.test(filePath)) return ts.ScriptKind.JSX;
  if (/\.(?:js|mjs|cjs)$/iu.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

export async function prewarmOntologySnapshots(rootDir: string): Promise<void> {
  const shared = activeSharedScanContext(rootDir);
  if (!shared) return;
  const domainDir = path.join(rootDir, "packages/kernel/src/domain");
  const protocolDir = path.join(rootDir, "packages/daemon/src/daemon-host/protocol");
  const required = [
    path.join(domainDir, "entity-kind-registry.ts"),
    path.join(domainDir, "action-declaration.ts"),
    path.join(protocolDir, "daemon-protocol-commands.ts"),
    path.join(protocolDir, "daemon-protocol-action-routes.ts"),
    path.join(domainDir, "doc-sync-canonical-events.ts"),
  ];
  if (required.some((p) => !existsSync(p))) return;
  const [registry, actions, commands, gui, events] = await Promise.all([
    import(pathToFileURL(path.join(domainDir, "entity-kind-registry.ts")).href),
    import(pathToFileURL(path.join(domainDir, "action-declaration.ts")).href),
    import(pathToFileURL(path.join(protocolDir, "daemon-protocol-commands.ts")).href),
    import(pathToFileURL(path.join(protocolDir, "daemon-protocol-action-routes.ts")).href),
    import(pathToFileURL(path.join(domainDir, "doc-sync-canonical-events.ts")).href),
  ]);

  const rawActions = actions.actionDeclarations;
  const artifactIngressKinds = [...(actions.artifactActionIngressKinds ?? [])];
  const closureSnapshot = {
    actions: hydrateActionDeclarations(rootDir, rawActions, artifactIngressKinds),
    kinds: registry.entityKindContracts.map(
      ({ kind, judgments, sourceContracts, policies, ontologyExemptions }: any) => ({
        kind,
        judgments,
        sourceContracts,
        policies,
        ontologyExemptions,
      }),
    ),
  };
  shared.cachedSnapshot("ontology-closure", () => closureSnapshot);

  const catalogResult = registry.entityKindContracts.map((contract: any) => ({
    kind: contract.kind,
    available: registry.explainEntityKind(contract.kind).transitions.available,
    actions: (contract.actionCatalog?.actions ?? []).map((action: any) => ({
      id: action.id,
      execution: action.execution === null ? null : { ingress: action.execution.ingress, read: action.execution.read },
      ...(Object.hasOwn(action, "concurrency") ? { concurrency: action.concurrency } : {}),
    })),
  }));
  const contractMap = new Map<string, any>(
    catalogResult.flatMap((row: any) => row.actions.map((action: any) => [`${row.kind}/${action.id}`, action])),
  );
  const hydratedCatalog = hydrateActionDeclarations(rootDir, rawActions);
  for (const declaration of hydratedCatalog.filter((row: any) =>
    row.ontology?.sources.some((source: any) => source.role !== "support"),
  )) {
    const contract = contractMap.get(declaration.catalogId);
    catalogResult.push({
      kind: declaration.kind,
      source: "ontology",
      available: [declaration.kind],
      actions: [
        {
          id: declaration.kind,
          execution: contract ? contract.execution : (declaration.ontology.execution ?? null),
          concurrency: contract ? contract.concurrency : declaration.ontology.concurrency,
        },
      ],
    });
  }
  shared.cachedSnapshot("catalog", () => catalogResult);

  const protocolIngress = [...commands.daemonProtocolCommands, ...gui.daemonActionRoutes];
  const ingress = [
    ...protocolIngress,
    ...hydratedCatalog.flatMap((row: any) =>
      (row.ontology?.sources ?? [])
        .filter((source: any) => source.role !== "support")
        .map((source: any) => ({ actionKind: row.kind, method: source.route, commandClass: row.executionClass })),
    ),
  ]
    .filter((entry: any) => entry.commandClass !== "repo-read")
    .map((entry: any) => ({ kind: entry.actionKind ?? entry.id, method: entry.method }));
  const actionCoverageSnapshot = {
    kinds: registry.entityKindContracts.map((contract: any) => contract.kind),
    stateStores: registry.entityKindContracts.map((contract: any) => ({
      kind: contract.kind,
      stateStores: contract.stateStores ?? null,
    })),
    effects: registry.entityKindContracts.flatMap((contract: any) =>
      (contract.actionCatalog?.actions ?? [])
        .filter((action: any) => action.execution && !action.execution.read)
        .map((action: any) => ({
          kind: contract.kind,
          action: action.id,
          ingress: action.execution.ingress,
          implementation: action.execution.implementation,
          policyAction: action.policy?.action ?? null,
        })),
    ),
    declarations: rawActions.map((entry: any) => ({
      kind: entry.kind,
      executionClass: entry.executionClass,
      residency: entry.residency.scope,
    })),
    artifactIngress: artifactIngressKinds,
    ingress,
  };
  shared.cachedSnapshot("action-coverage", () => actionCoverageSnapshot);
  shared.cachedSnapshot("state-authority", () => ({
    ...actionCoverageSnapshot,
    canonicalEvents: events.canonicalEventSchemas.map(({ schema, owner }: any) => ({ schema, owner })),
  }));
}

export interface OntologyVerifyContext {
  readonly rootDir: string;
  readonly baseRef: string;
  readonly allFiles: readonly string[];
  listFiles(prefixes?: readonly string[]): string[];
  hasFile(rel: string): boolean;
  readText(relOrAbs: string): string;
  getSourceFile(rel: string): ts.SourceFile;
  getProgram(): { readonly program: ts.Program; readonly checker: ts.TypeChecker };
  getOntologyScan(): Promise<{ readonly filesScanned: number; readonly candidates: readonly any[] }>;
  getClosureSnapshot(): any;
  getStateAuthoritySnapshot(): any;
  getCatalogSnapshot(): any;
  importRepoModule<T = any>(relPath: string): Promise<T>;
}

export function openOntologyVerifyContext(
  rootDir: string = process.cwd(),
  options: { readonly baseRef?: string; readonly includeTypeProgram?: boolean } = {},
): OntologyVerifyContext {
  const resolvedRoot = path.resolve(rootDir);
  const baseRef = options.baseRef ?? "origin/main";
  const shared = activeSharedScanContext(resolvedRoot);
  const allFiles = listWorktreeFiles(resolvedRoot);
  const allFileSet = new Set(allFiles);
  const textCache = new Map<string, string>();
  const standaloneAstCache = new Map<string, ts.SourceFile>();

  let cachedProgram: { program: ts.Program; checker: ts.TypeChecker } | null = null;
  let cachedOntologyScan: { filesScanned: number; candidates: any[] } | null = null;
  let cachedClosureSnapshot: any = null;
  let cachedStateSnapshot: any = null;
  let cachedCatalogSnapshot: any = null;

  function toRel(relOrAbs: string): string {
    if (!path.isAbsolute(relOrAbs)) return relOrAbs.replaceAll("\\", "/");
    return toPosix(path.relative(resolvedRoot, relOrAbs));
  }

  function readText(relOrAbs: string): string {
    const abs = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(resolvedRoot, relOrAbs);
    if (shared) return shared.readTextSync(abs);
    const cached = textCache.get(abs);
    if (cached !== undefined) return cached;
    const content = readFileSync(abs, "utf8");
    textCache.set(abs, content);
    return content;
  }

  function buildSharedProgram(): { program: ts.Program; checker: ts.TypeChecker } {
    if (cachedProgram !== null) return cachedProgram;
    const rootFiles = allFiles.filter(
      (file) =>
        CODE_FILE_RE.test(file) &&
        !file.endsWith(".d.ts") &&
        !TEST_OR_FIXTURE_RE.test(file) &&
        !/(?:^|\/)(?:dist|dist-electron|coverage|build)\//u.test(file) &&
        (file.startsWith("packages/kernel/src/") ||
          (/^packages\/(?:daemon|storage)\/src\//u.test(file) && readText(file).includes("child_process"))),
    );
    const absByPosix = new Map<string, string>();
    for (const rel of rootFiles) {
      const abs = toPosix(path.resolve(resolvedRoot, rel));
      absByPosix.set(abs, rel);
    }

    const compilerOptions: ts.CompilerOptions = {
      allowJs: true,
      checkJs: false,
      jsx: ts.JsxEmit.Preserve,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      noEmit: true,
      noLib: true,
      skipLibCheck: true,
      skipDefaultLibCheck: true,
      types: [],
      target: ts.ScriptTarget.ESNext,
    };

    const host = ts.createCompilerHost(compilerOptions, true);
    host.getSourceFile = (fileName, languageVersion) => {
      const normalized = toPosix(path.resolve(fileName));
      const rel = absByPosix.get(normalized);
      if (rel === undefined) return undefined;
      const text = readText(rel);
      return ts.createSourceFile(fileName, text, languageVersion, true, inferredScriptKind(rel));
    };
    host.resolveModuleNameLiterals = (moduleLiterals, containingFile) =>
      moduleLiterals.map((literal) => {
        const spec = literal.text;
        if (!spec.startsWith(".")) return { resolvedModule: undefined };
        const base = toPosix(path.resolve(path.dirname(containingFile), spec));
        const candidates = [
          base,
          `${base}.ts`,
          `${base}.tsx`,
          `${base}.mts`,
          `${base}.mjs`,
          `${base}.js`,
          `${base}/index.ts`,
          `${base}/index.tsx`,
          `${base}/index.mjs`,
          base.replace(/\.js$/u, ".ts"),
          base.replace(/\.mjs$/u, ".mts"),
        ];
        for (const candidate of candidates) {
          if (absByPosix.has(candidate)) {
            const extension = candidate.endsWith(".tsx")
              ? ts.Extension.Tsx
              : candidate.endsWith(".mts")
                ? ts.Extension.Mts
                : candidate.endsWith(".mjs")
                  ? ts.Extension.Mjs
                  : candidate.endsWith(".js")
                    ? ts.Extension.Js
                    : ts.Extension.Ts;
            return {
              resolvedModule: {
                resolvedFileName: candidate,
                extension,
                isExternalLibraryImport: false,
              },
            };
          }
        }
        return { resolvedModule: undefined };
      });

    const program = ts.createProgram({
      rootNames: rootFiles.map((rel) => path.resolve(resolvedRoot, rel)),
      options: compilerOptions,
      host,
    });
    const checker = program.getTypeChecker();
    cachedProgram = { program, checker };
    return cachedProgram;
  }

  function getSourceFile(rel: string): ts.SourceFile {
    const normalized = toRel(rel);
    if (cachedProgram !== null) {
      const fromProgram = cachedProgram.program.getSourceFile(path.resolve(resolvedRoot, normalized));
      if (fromProgram) return fromProgram;
    }
    if (shared) return shared.sourceFile(normalized, readText(normalized), inferredScriptKind(normalized));
    const cached = standaloneAstCache.get(normalized);
    if (cached) return cached;
    const text = readText(normalized);
    const sf = ts.createSourceFile(normalized, text, ts.ScriptTarget.Latest, true, inferredScriptKind(normalized));
    standaloneAstCache.set(normalized, sf);
    return sf;
  }

  function listFiles(prefixes?: readonly string[]): string[] {
    if (!prefixes || prefixes.length === 0) return [...allFiles];
    const clean = prefixes.map((p) => p.replaceAll("\\", "/").replace(/\/+$/u, ""));
    return allFiles.filter((file) => clean.some((p) => file === p || file.startsWith(`${p}/`)));
  }

  async function getOntologyScan(): Promise<{ filesScanned: number; candidates: any[] }> {
    if (cachedOntologyScan !== null) return cachedOntologyScan;
    const shared = activeSharedScanContext(resolvedRoot);
    if (shared) {
      let result: any = null;
      const promise = scanOntologySourcesFast(resolvedRoot, readText, getSourceFile);
      result = await promise;
      shared.cachedOntologyScan(() => result);
      cachedOntologyScan = result;
      return result;
    }
    cachedOntologyScan = await scanOntologySourcesFast(resolvedRoot, readText, getSourceFile);
    return cachedOntologyScan;
  }

  return {
    rootDir: resolvedRoot,
    baseRef,
    allFiles,
    listFiles,
    hasFile: (rel) => allFileSet.has(rel.replaceAll("\\", "/")),
    readText,
    getSourceFile,
    getProgram: buildSharedProgram,
    getOntologyScan,
    getClosureSnapshot: () => (cachedClosureSnapshot ??= loadOntologyClosureSnapshot(resolvedRoot)),
    getStateAuthoritySnapshot: () => (cachedStateSnapshot ??= loadStateAuthoritySnapshot(resolvedRoot)),
    getCatalogSnapshot: () => (cachedCatalogSnapshot ??= loadCatalogSnapshot(resolvedRoot)),
    importRepoModule: <T = any>(relPath: string) =>
      import(pathToFileURL(path.resolve(resolvedRoot, relPath)).href) as Promise<T>,
  };
}
