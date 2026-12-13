import { hash as sha256 } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { activeSharedScanContext } from "../gates/shared-scan-context.mjs";
import type { OntologyVerifyContext } from "./context.ts";
import { readPerFileDiskCache, writePerFileDiskCache } from "./scan-cache.ts";

const sourceExtensions = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const sourceCounterpartExtensions = new Map([
  [".js", ".ts"],
  [".jsx", ".tsx"],
  [".mjs", ".mts"],
  [".cjs", ".cts"],
]);

const architecturePackages = [
  { id: "kernel", c4Id: "kernel", root: "packages/kernel", packageName: "@harness-anything/kernel" },
  { id: "storage", c4Id: "storage", root: "packages/storage", packageName: "@harness-anything/storage" },
  {
    id: "application",
    c4Id: "application",
    root: "packages/application",
    packageName: "@harness-anything/application",
  },
  { id: "preset", c4Id: "preset", root: "packages/preset", packageName: "@harness-anything/preset" },
  {
    id: "authorization",
    c4Id: "authorization",
    root: "packages/authorization",
    packageName: "@harness-anything/authorization",
  },
  { id: "dsh-plugin", c4Id: "dshPlugin", root: "packages/dsh-plugin", packageName: "@harness-anything/dsh-plugin" },
  { id: "daemon", c4Id: "daemon", root: "packages/daemon", packageName: "@harness-anything/daemon" },
  { id: "cli", c4Id: "cli", root: "packages/cli", packageName: "@harness-anything/cli" },
  { id: "gui", c4Id: "gui", root: "packages/gui", packageName: "@harness-anything/gui" },
];

const allowedPackageEdgeSet = new Set([
  "storage->kernel",
  "preset->kernel",
  "application->kernel",
  "authorization->kernel",
  "dsh-plugin->kernel",
  "daemon->kernel",
  "daemon->storage",
  "daemon->application",
  "daemon->preset",
  "daemon->authorization",
  "cli->daemon",
  "cli->kernel",
  "cli->preset",
  "gui->daemon",
  "gui->kernel",
  "gui->preset",
  "gui->authorization",
]);

const expectedRelations = new Map<string, "allowed" | "forbidden">(
  architecturePackages.flatMap(({ id: from }) =>
    architecturePackages
      .filter(({ id: to }) => to !== from)
      .map(
        ({ id: to }) =>
          [`${from}->${to}`, allowedPackageEdgeSet.has(`${from}->${to}`) ? "allowed" : "forbidden"] as const,
      ),
  ),
);
const modelNodeIdToPackageId = new Map<string, string>([
  ...architecturePackages.map(({ c4Id, id }) => [c4Id, id] as const),
  ...architecturePackages.map(({ id }) => [id, id] as const),
]);
const planeOrder = ["writer-cell", "runtime-engine", "fleet-sync", "daemon-host"];
const planeRank = new Map(planeOrder.map((p, i) => [p, i]));
const sourceRoot = "packages/authorization/src/";
const packageRootAuth = "packages/authorization/";
const sourceSlices = new Map<string, string[]>([
  ["builtin", ["builtin"]],
  ["keycloak", ["keycloak"]],
  ["gui", ["gui"]],
  ["keycloak-gui", ["gui", "keycloak-gui"]],
]);
const hostSlices: Record<string, string[]> = { cli: [], daemon: ["builtin", "keycloak"], gui: ["gui", "keycloak-gui"] };

function authorizationImportViolation(importer: string, specifier: string, resolved: string | null): string | null {
  const sourceSlice = importer.startsWith(sourceRoot) ? importer.slice(sourceRoot.length).split("/")[0] : null;
  const host = /^packages\/(cli|daemon|gui)\/src\//u.exec(importer)?.[1];
  const allowed = sourceSlice ? (sourceSlices.get(sourceSlice) ?? []) : host ? hostSlices[host] : null;
  if (!allowed) return null;
  const pkgName = "@harness-anything/authorization";
  const specifierSlice =
    specifier === pkgName ? "" : specifier.startsWith(`${pkgName}/`) ? specifier.split("/")[2] : null;
  const resolvedSlice = resolved?.startsWith(sourceRoot)
    ? resolved.slice(sourceRoot.length).split("/")[0]
    : resolved?.startsWith(packageRootAuth)
      ? ""
      : null;
  if (
    (specifierSlice !== null && !allowed.includes(specifierSlice)) ||
    (resolvedSlice !== null && !allowed.includes(resolvedSlice)) ||
    ((sourceSlice === "builtin" || sourceSlice === "keycloak") && /^react(?:\/|$)/u.test(specifier))
  ) {
    return `authorization boundary: ${sourceSlice ?? host} must not import ${specifier}`;
  }
  return null;
}

function planeForPath(file: string): string | null {
  return /^packages\/daemon\/src\/(writer-cell|runtime-engine|fleet-sync|daemon-host)(?:\/|$)/u.exec(file)?.[1] ?? null;
}

function internalDependencyNames(section: any): string[] {
  return section && typeof section === "object"
    ? Object.keys(section)
        .filter((d) => d.startsWith("@harness-anything/"))
        .sort()
    : [];
}

function resolutionModeFromAttributes(attributes: ts.ImportAttributes | undefined): "import" | "require" | undefined {
  const mode = attributes?.elements?.find(({ name }) => name.text === "resolution-mode")?.value;
  const text = mode && ts.isStringLiteral(mode) ? mode.text : undefined;
  return text === "import" || text === "require" ? text : undefined;
}

function extractImports(ctx: OntologyVerifyContext, file: string) {
  const sf = ctx.getSourceFile(file);
  const imports: Array<{ specifier: string; line: number; kind: string; resolutionMode?: string }> = [];
  const add = (moduleSpecifier: ts.Expression | undefined, kind: string, resolutionMode?: string) => {
    if (!moduleSpecifier || !ts.isStringLiteralLike(moduleSpecifier)) return;
    const { line } = sf.getLineAndCharacterOfPosition(moduleSpecifier.getStart(sf));
    imports.push({
      specifier: moduleSpecifier.text,
      line: line + 1,
      kind,
      ...(resolutionMode ? { resolutionMode } : {}),
    });
  };
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) {
      add(
        st.moduleSpecifier,
        ts.isImportDeclaration(st)
          ? st.importClause?.isTypeOnly
            ? "import-type"
            : "import"
          : st.isTypeOnly
            ? "import-type"
            : "reexport",
        resolutionModeFromAttributes(st.attributes),
      );
    } else if (ts.isImportEqualsDeclaration(st) && ts.isExternalModuleReference(st.moduleReference)) {
      add(st.moduleReference.expression, "require");
    }
  }
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const dynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const requireCall = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((dynamicImport || requireCall) && node.arguments.length > 0)
        add(node.arguments[0], dynamicImport ? "dynamic" : "require");
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal, "import-type", resolutionModeFromAttributes(node.attributes));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const diagnostics = ((sf as any).parseDiagnostics ?? []).map((d: ts.Diagnostic) => {
    const { line, character } = sf.getLineAndCharacterOfPosition(d.start ?? 0);
    return { line: line + 1, col: character + 1, msg: ts.flattenDiagnosticMessageText(d.messageText, " ") };
  });
  return { imports, diagnostics };
}

function wildcardCapture(value: string, pattern: string): string | null {
  const marker = pattern.indexOf("*");
  if (marker < 0) return value === pattern ? "" : null;
  const prefix = pattern.slice(0, marker);
  const suffix = pattern.slice(marker + 1);
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) return null;
  return value.slice(prefix.length, value.length - suffix.length);
}

function exportTargets(entry: any, conditions: Set<string>): string[] {
  if (typeof entry === "string") return [entry];
  if (Array.isArray(entry)) return entry.flatMap((t) => exportTargets(t, conditions));
  if (!entry || typeof entry !== "object") return [];
  for (const [cond, target] of Object.entries(entry)) {
    if (cond !== "default" && !conditions.has(cond)) continue;
    const targets = exportTargets(target, conditions);
    if (targets.length > 0) return targets;
  }
  return [];
}

function resolveExportTargets(pkg: any, specifier: string, kind: string, resolutionMode?: string): string[] {
  const segments = specifier.split("/");
  const pkgNameLen = pkg.name.startsWith("@") ? 2 : 1;
  const pkgPath = segments.slice(pkgNameLen).join("/");
  const exportKey = pkgPath ? `./${pkgPath}` : ".";
  const exportsObj = pkg.exports;
  const conditions = new Set(["node", "node-addons", resolutionMode ?? (kind === "require" ? "require" : "import")]);
  if (kind === "import-type") conditions.add("types");
  if (typeof exportsObj === "string" || Array.isArray(exportsObj))
    return exportKey === "." ? exportTargets(exportsObj, conditions) : [];
  if (!exportsObj || typeof exportsObj !== "object") return [];
  const hasSubpath = Object.keys(exportsObj).some((k) => k.startsWith("."));
  let entry = hasSubpath ? exportsObj[exportKey] : exportKey === "." ? exportsObj : undefined;
  let capture = "";
  if (entry === undefined && hasSubpath) {
    const match = Object.keys(exportsObj)
      .map((key) => ({ key, capture: wildcardCapture(exportKey, key) }))
      .filter(({ key, capture: v }) => key.includes("*") && v !== null)
      .sort((a, b) => b.key.indexOf("*") - a.key.indexOf("*") || b.key.length - a.key.length)[0];
    if (match) {
      entry = exportsObj[match.key];
      capture = match.capture!;
    }
  }
  return exportTargets(entry, conditions).map((t) => t.replaceAll("*", capture));
}

function stripModelComments(modelText: string): string {
  let result = "";
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < modelText.length; i += 1) {
    const cur = modelText[i];
    const next = modelText[i + 1];
    if (quote) {
      result += cur;
      if (escaped) escaped = false;
      else if (cur === "\\") escaped = true;
      else if (cur === quote) quote = null;
      continue;
    }
    if (cur === "'" || cur === '"') {
      quote = cur;
      result += cur;
      continue;
    }
    if (cur === "/" && next === "/") {
      while (i < modelText.length && modelText[i] !== "\n") i += 1;
      if (i < modelText.length) result += "\n";
      continue;
    }
    if (cur === "/" && next === "*") {
      const end = modelText.indexOf("*/", i + 2);
      if (end < 0) throw new Error("unterminated block comment");
      result += modelText.slice(i, end + 2).replace(/[^\n]/gu, " ");
      i = end + 1;
      continue;
    }
    result += cur;
  }
  return result;
}

function compareModel(modelText: string, modelPath: string): string[] {
  let activeModel: string;
  try {
    activeModel = stripModelComments(modelText);
  } catch (e: any) {
    return [`${modelPath}: ${e.message}`];
  }
  const lines = activeModel.split(/\r?\n/u);
  const relations: any[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const header = /^ {2}([A-Za-z_$][\w$]*)\s*->\s*([A-Za-z_$][\w$]*)\s+/u.exec(lines[i]);
    if (!header) continue;
    const block: string[] = [];
    while (i < lines.length) {
      block.push(lines[i]);
      if (i > 0 && lines[i] === "  }") break;
      i += 1;
    }
    const body = block.join("\n");
    const from = modelNodeIdToPackageId.get(header[1]) ?? null;
    const to = modelNodeIdToPackageId.get(header[2]) ?? null;
    const archId = /\barchId\s+'(relation\.code\.[^']+)'/u.exec(body)?.[1];
    if (!archId && (!from || !to)) continue;
    const expectation = /\bexpectation\s+'(allowed|forbidden)'/u.exec(body)?.[1] ?? null;
    const importsExtractor = /\bextractorIds\s+\[[^\]]*'js-ts-imports'/u.test(body);
    relations.push({ archId: archId ?? "<missing archId>", from, to, expectation, importsExtractor });
  }
  const violations: string[] = [];
  const actual = new Map<string, any>();
  const parsedIds = new Set(relations.map((r) => r.archId));
  for (const [, archId] of activeModel.matchAll(/\barchId\s+'(relation\.code\.[^']+)'/gu)) {
    if (!parsedIds.has(archId))
      violations.push(`${modelPath}: ${archId} could not be parsed as a package import relation`);
  }
  for (const rel of relations) {
    if (!rel.from || !rel.to) {
      violations.push(`${modelPath}: ${rel.archId} references an unmapped package node`);
      continue;
    }
    const key = `${rel.from}->${rel.to}`;
    if (actual.has(key)) violations.push(`${modelPath}: duplicate package import relation ${key}`);
    actual.set(key, rel);
  }
  for (const [key, expectation] of expectedRelations) {
    const rel = actual.get(key);
    if (!rel) {
      violations.push(`${modelPath}: model.c4 import relations differ: missing ${key} (${expectation})`);
      continue;
    }
    const expectedArchId = `relation.code.${key.replace("->", "-")}${expectation === "forbidden" ? "-forbidden" : ""}`;
    if (rel.archId !== expectedArchId) violations.push(`${modelPath}: ${key} must use archId '${expectedArchId}'`);
    if (rel.expectation !== expectation)
      violations.push(
        `${modelPath}: ${rel.archId} expects ${rel.expectation ?? "no expectation"}; canonical rule is ${expectation}`,
      );
    if (!rel.importsExtractor)
      violations.push(`${modelPath}: ${rel.archId} must declare extractorIds ['js-ts-imports']`);
  }
  for (const [key, rel] of actual) {
    if (!expectedRelations.has(key))
      violations.push(
        `${modelPath}: model.c4 import relations differ: unexpected ${key} (${rel.expectation ?? "no expectation"})`,
      );
  }
  return violations;
}

export function checkC4ArchitectureWithContext(ctx: OntologyVerifyContext): string[] {
  const pkgFiles = ctx.listFiles(["packages"]);
  const packages: any[] = [];
  for (const rel of pkgFiles.filter((f) => path.posix.basename(f) === "package.json")) {
    const json = JSON.parse(ctx.readText(rel));
    if (typeof json.name === "string") {
      packages.push({
        name: json.name,
        root: path.posix.dirname(rel),
        exports: json.exports,
        type: json.type,
        private: json.private === true,
        dependencies: internalDependencyNames(json.dependencies),
        peerDependencies: internalDependencyNames(json.peerDependencies),
        optionalDependencies: internalDependencyNames(json.optionalDependencies),
        devDependencies: internalDependencyNames(json.devDependencies),
      });
    }
  }
  const sourceFiles = pkgFiles
    .filter((f) => sourceExtensions.has(path.posix.extname(f)) && packages.some((p) => f.startsWith(`${p.root}/src/`)))
    .sort();
  const sourceFileSet = new Set(sourceFiles);
  const packagesByName = new Map(packages.map((p) => [p.name, p]));
  const packageEntries = packages.map((pkg) => {
    const authored = architecturePackages.find((a) => a.packageName === pkg.name && a.root === pkg.root);
    return authored
      ? { ...authored, root: pkg.root, private: pkg.private, modeled: true }
      : { id: `unmodeled:${pkg.name}`, packageName: pkg.name, root: pkg.root, private: pkg.private, modeled: false };
  });
  const packageForPath = (file: string) =>
    packageEntries
      .filter((p) => file === p.root || file.startsWith(`${p.root}/`))
      .sort((a, b) => b.root.length - a.root.length)[0] ?? null;

  const sourceFileForTarget = (target: string, pkgRoot: string): string | null => {
    if (typeof target !== "string" || !target.startsWith("./")) return null;
    const absPkg = path.resolve(ctx.rootDir, pkgRoot);
    const abs = path.resolve(absPkg, target);
    if (abs !== absPkg && !abs.startsWith(`${absPkg}${path.sep}`)) return null;
    const candidates = [abs];
    const ext = path.extname(abs);
    const counterpart = sourceCounterpartExtensions.get(ext);
    if (counterpart) candidates.push(`${abs.slice(0, -ext.length)}${counterpart}`);
    for (const c of candidates) {
      const rel = path.relative(ctx.rootDir, c).split(path.sep).join("/");
      if (sourceFileSet.has(rel)) return rel;
    }
    return null;
  };

  const resolveTarget = (importer: string, specifier: string, kind: string, resolutionMode?: string): string | null => {
    if (specifier.startsWith(".")) {
      const resolved = path.resolve(ctx.rootDir, path.posix.dirname(importer), specifier);
      for (const c of [resolved, ...[...sourceExtensions].map((e) => `${resolved}${e}`)]) {
        const rel = path.relative(ctx.rootDir, c).split(path.sep).join("/");
        if (sourceFileSet.has(rel)) return rel;
      }
      for (const e of sourceExtensions) {
        const indexRel = path
          .relative(ctx.rootDir, path.join(resolved, `index${e}`))
          .split(path.sep)
          .join("/");
        if (sourceFileSet.has(indexRel)) return indexRel;
      }
      return path.relative(ctx.rootDir, resolved).split(path.sep).join("/");
    }
    const segs = specifier.split("/");
    const pkgName = specifier.startsWith("@") ? segs.slice(0, 2).join("/") : segs[0];
    const pkg = packagesByName.get(pkgName);
    if (!pkg) return null;
    const ext = path.posix.extname(importer);
    const defaultMode = [".mts", ".mjs"].includes(ext)
      ? "import"
      : [".cts", ".cjs"].includes(ext)
        ? "require"
        : pkg.type === "module"
          ? "import"
          : "require";
    const mode = ["import", "reexport", "import-type"].includes(kind) ? (resolutionMode ?? defaultMode) : undefined;
    for (const target of resolveExportTargets(pkg, specifier, kind, mode)) {
      const sf = sourceFileForTarget(target, pkg.root);
      if (sf) return sf;
    }
    return null;
  };

  const violations: string[] = [];
  if (sourceFiles.length === 0) violations.push("packages/: no workspace source files found");
  for (const p of packageEntries) {
    if (!p.modeled)
      violations.push(`${p.root}: workspace package ${p.packageName} has no canonical architecture endpoint`);
  }
  if (packages.length > 0) {
    const discovered = new Set(packages.map((p) => `${p.name}@${p.root}`));
    for (const expected of architecturePackages) {
      if (!discovered.has(`${expected.packageName}@${expected.root}`)) {
        violations.push(
          `${expected.root}/package.json: modeled workspace package ${expected.packageName} is missing from packages/`,
        );
      }
    }
  }

  const diskCache = activeSharedScanContext(ctx.rootDir)
    ? readPerFileDiskCache(ctx.rootDir, "ontology-c4-v1.json")
    : null;
  let cacheDirty = false;
  const importedBySource = new Map<string, Set<string>>();

  for (const file of sourceFiles) {
    const text = ctx.readText(file);
    const digest = diskCache ? sha256("sha256", text) : null;
    let parsed: { imports: any[]; diagnostics: any[] };
    if (diskCache && digest && diskCache[file]?.digest === digest && Array.isArray(diskCache[file].imports)) {
      parsed = diskCache[file];
    } else {
      parsed = extractImports(ctx, file);
      if (diskCache && digest) {
        diskCache[file] = { digest, ...parsed };
        cacheDirty = true;
      }
    }
    for (const d of parsed.diagnostics)
      violations.push(`${file}:${d.line}:${d.col}: TypeScript AST parse error: ${d.msg}`);

    const sourcePackage = packageForPath(file);
    const sourceManifest = sourcePackage ? packagesByName.get(sourcePackage.packageName) : null;
    const sourcePlane = planeForPath(file);
    if (sourcePackage?.id === "daemon" && file.startsWith("packages/daemon/src/") && !sourcePlane) {
      violations.push(`${file}: daemon source file must be assigned to one of ${planeOrder.join(", ")}`);
    }

    for (const imported of parsed.imports) {
      const internalName = imported.specifier.startsWith("@harness-anything/")
        ? imported.specifier.split("/").slice(0, 2).join("/")
        : null;
      if (internalName && !packagesByName.has(internalName)) {
        violations.push(
          `${file}:${imported.line}: ${sourcePackage?.packageName ?? file} imports unknown workspace package ${internalName}`,
        );
        continue;
      }
      const target = resolveTarget(file, imported.specifier, imported.kind, imported.resolutionMode);
      const targetPackage = imported.specifier.startsWith(".")
        ? target
          ? packageForPath(target)
          : null
        : (() => {
            const segs = imported.specifier.split("/");
            const pkgName = imported.specifier.startsWith("@") ? segs.slice(0, 2).join("/") : segs[0];
            const p = packagesByName.get(pkgName);
            return p ? packageForPath(p.root) : null;
          })();

      const authViolation = authorizationImportViolation(file, imported.specifier, target);
      if (authViolation) violations.push(`${file}:${imported.line}: ${authViolation}`);
      const targetPlane = targetPackage?.id === "daemon" && target ? planeForPath(target) : null;

      if (sourcePackage && targetPackage && sourcePackage.id !== targetPackage.id) {
        let targets = importedBySource.get(sourcePackage.id);
        if (!targets) {
          targets = new Set();
          importedBySource.set(sourcePackage.id, targets);
        }
        targets.add(targetPackage.id);
        const expectation = expectedRelations.get(`${sourcePackage.id}->${targetPackage.id}`);
        if (expectation !== "allowed") {
          const label = expectation === "forbidden" ? "is forbidden" : "has no canonical allowed relation";
          violations.push(
            `${file}:${imported.line}: ${sourcePackage.id} -> ${targetPackage.id} ${label} (${imported.kind} ${imported.specifier})`,
          );
        } else if (sourcePackage.modeled && targetPackage.modeled) {
          const okDep =
            sourceManifest &&
            (sourceManifest.dependencies.includes(targetPackage.packageName) ||
              sourceManifest.peerDependencies.includes(targetPackage.packageName) ||
              sourceManifest.optionalDependencies.includes(targetPackage.packageName) ||
              (!sourceManifest.private &&
                targetPackage.private === true &&
                sourceManifest.devDependencies.includes(targetPackage.packageName)));
          if (!okDep) {
            const expectedField =
              !sourceManifest?.private && targetPackage.private ? "devDependencies" : "dependencies/peerDependencies";
            violations.push(
              `${file}:${imported.line}: ${sourcePackage.packageName} imports ${targetPackage.packageName} (${imported.specifier}) without declaring it in ${sourcePackage.root}/package.json ${expectedField}`,
            );
          }
        }
      }
      if (sourcePlane && targetPlane) {
        if ((planeRank.get(targetPlane) ?? -1) > (planeRank.get(sourcePlane) ?? -1)) {
          violations.push(
            `${file}:${imported.line}: ${sourcePlane} -> ${targetPlane} is forbidden (${imported.kind} ${imported.specifier})`,
          );
        }
      } else if (sourcePlane && targetPackage?.id === "daemon") {
        violations.push(
          `${file}:${imported.line}: ${sourcePlane} ${target ? "imports an unassigned daemon source file" : "cannot resolve daemon workspace export to an assigned source file"} (${imported.kind} ${imported.specifier})`,
        );
      }
    }
  }
  if (diskCache && cacheDirty) writePerFileDiskCache(ctx.rootDir, "ontology-c4-v1.json", diskCache);

  const entriesByName = new Map(packageEntries.map((e) => [e.packageName, e]));
  for (const srcEntry of packageEntries) {
    const manifest = packagesByName.get(srcEntry.packageName);
    if (!manifest) continue;
    const importedTargets = importedBySource.get(srcEntry.id) ?? new Set<string>();
    for (const [section, names] of [
      ["dependencies", manifest.dependencies],
      ["peerDependencies", manifest.peerDependencies],
      ["optionalDependencies", manifest.optionalDependencies],
    ] as const) {
      for (const depName of names) {
        if (depName === srcEntry.packageName) {
          violations.push(`${srcEntry.root}/package.json: ${section}.${depName} cannot reference itself`);
          continue;
        }
        const targetEntry = entriesByName.get(depName);
        if (!targetEntry) {
          violations.push(`${srcEntry.root}/package.json: ${section}.${depName} references missing workspace package`);
          continue;
        }
        if (!srcEntry.modeled || !targetEntry.modeled) continue;
        if (expectedRelations.get(`${srcEntry.id}->${targetEntry.id}`) !== "allowed") {
          violations.push(
            `${srcEntry.root}/package.json: ${section}.${depName} (${srcEntry.id} -> ${targetEntry.id}) is forbidden by C4 rules`,
          );
        } else if (!srcEntry.private && targetEntry.private) {
          violations.push(
            `${srcEntry.root}/package.json: public package must not declare private ${depName} in ${section}`,
          );
        } else if (!importedTargets.has(targetEntry.id)) {
          violations.push(
            `${srcEntry.root}/package.json: ${section}.${depName} is a ghost internal dependency (0 imports in ${srcEntry.root}/src)`,
          );
        }
      }
    }
    for (const depName of manifest.devDependencies) {
      if (depName === srcEntry.packageName) {
        violations.push(`${srcEntry.root}/package.json: devDependencies.${depName} cannot reference itself`);
        continue;
      }
      const targetEntry = entriesByName.get(depName);
      if (!targetEntry) {
        violations.push(
          `${srcEntry.root}/package.json: devDependencies.${depName} references missing workspace package`,
        );
        continue;
      }
      if (srcEntry.modeled && targetEntry.modeled && !srcEntry.private && targetEntry.private) {
        if (expectedRelations.get(`${srcEntry.id}->${targetEntry.id}`) !== "allowed") {
          violations.push(
            `${srcEntry.root}/package.json: devDependencies.${depName} (${srcEntry.id} -> ${targetEntry.id}) is forbidden by C4 rules`,
          );
        } else if (!importedTargets.has(targetEntry.id)) {
          violations.push(
            `${srcEntry.root}/package.json: devDependencies.${depName} is a ghost internal dependency (0 imports in ${srcEntry.root}/src)`,
          );
        }
      }
    }
  }

  // Check in-repo model.c4 if present (ignoring external canonical-ledger model outside linked worktrees)
  const localModelAbs = path.join(ctx.rootDir, "harness/context/architecture/model/model.c4");
  const ledgerModelAbs = path.join(ctx.rootDir, ".harness/ledger-files/context/architecture/model/model.c4");
  const modelToRead = existsSync(localModelAbs) ? localModelAbs : existsSync(ledgerModelAbs) ? ledgerModelAbs : null;
  if (modelToRead) {
    const modelRel = path.relative(ctx.rootDir, modelToRead).split(path.sep).join("/");
    violations.push(...compareModel(ctx.readText(modelToRead), modelRel));
  }

  return violations.sort((a, b) => a.localeCompare(b));
}
