import { hash as sha256 } from "node:crypto";
import ts from "typescript";
import { activeSharedScanContext } from "../gates/shared-scan-context.mjs";
import type { OntologyVerifyContext } from "./context.ts";
import { readPerFileDiskCache, writePerFileDiskCache } from "./scan-cache.ts";

const FLEET_ROOTS = ["packages/daemon/src/daemon-host/fleet/", "packages/daemon/src/fleet-sync/fleet/"];
const FORWARDING_BOUNDARY_SOURCES = new Set([
  "packages/cli/src/daemon/fleet-payload-serializer.ts",
  "packages/daemon/src/daemon-host/fleet/forwarding-port.ts",
]);

function lineAt(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

function callArgument(source: string, openParen: number): string {
  let depth = 1;
  let quote: string | null = null;
  let escaped = false;
  for (let i = openParen + 1; i < source.length; i += 1) {
    const ch = source[i];
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return source.slice(openParen + 1, i);
    }
  }
  return source.slice(openParen + 1);
}

function findFleetTransferBypasses(source: string, fileName: string): string[] {
  const violations: string[] = [];
  const socketAliases = new Set(["socket"]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const m of source.matchAll(
      /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*(?:as\s+[A-Za-z_$][\w$<>.[\]| ]*)?;/gu,
    )) {
      if (socketAliases.has(m[2]) && !socketAliases.has(m[1])) {
        socketAliases.add(m[1]);
        changed = true;
      }
    }
  }
  const wrappers = new Set<string>();
  for (const m of source.matchAll(
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(?:\{[\s\S]*?\}|[^;\n]+)/gu,
  )) {
    if (/JSON\s*\.\s*stringify/gu.test(m[0])) wrappers.add(m[1]);
  }
  for (const m of source.matchAll(
    /\bfunction\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{[\s\S]*?JSON\s*\.\s*stringify[\s\S]*?\}/gu,
  )) {
    wrappers.add(m[1]);
  }
  const stringifyAliases = new Set<string>();
  for (const m of source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*JSON\s*\.\s*stringify\s*\(/gu))
    stringifyAliases.add(m[1]);
  for (const m of source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*JSON\s*\.\s*stringify\s*;/gu))
    stringifyAliases.add(m[1]);
  changed = true;
  while (changed) {
    changed = false;
    for (const m of source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*;/gu)) {
      if (stringifyAliases.has(m[2]) && !stringifyAliases.has(m[1])) {
        stringifyAliases.add(m[1]);
        changed = true;
      }
    }
    for (const m of source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*\(/gu)) {
      if ((stringifyAliases.has(m[2]) || wrappers.has(m[2])) && !stringifyAliases.has(m[1])) {
        stringifyAliases.add(m[1]);
        changed = true;
      }
    }
  }
  const boundedVars = new Set(
    [...source.matchAll(/for\s+await\s*\(\s*const\s+([A-Za-z_$][\w$]*)\s+of\s+encodeFleetFrames\s*\(/gu)].map(
      (m) => m[1],
    ),
  );

  for (const alias of socketAliases) {
    for (const match of source.matchAll(new RegExp(`\\b${alias}\\s*\\.\\s*write\\s*\\(`, "gu"))) {
      const arg = callArgument(source, match.index! + match[0].lastIndexOf("("));
      const directJson = /JSON\s*\.\s*stringify\s*\(/u.test(arg);
      const varJson = [...stringifyAliases].some((name) => new RegExp(`\\b${name}\\b`, "u").test(arg));
      const wrapperJson = [...wrappers].some((name) => new RegExp(`\\b${name}\\s*\\(`, "u").test(arg));
      if (!directJson && !varJson && !wrapperJson) continue;
      const serializations = [...arg.matchAll(/JSON\s*\.\s*stringify\s*\(\s*([A-Za-z_$][\w$]*)/gu)];
      if (directJson && serializations.length > 0 && serializations.every((s) => boundedVars.has(s[1]))) continue;
      violations.push(
        `${fileName}:${lineAt(source, match.index!)}: ${directJson ? "direct JSON socket write" : "JSON payload reaches socket.write through a variable"}`,
      );
    }
  }
  for (const match of source.matchAll(/fleet\.task\.evidence\/v1|assertFleetReadFits\s*\(/gu)) {
    violations.push(
      `${fileName}:${lineAt(source, match.index!)}: ${match[0].startsWith("fleet.") ? "retired per-read evidence transport" : "read face owns the Fleet frame limit"}`,
    );
  }
  return violations;
}

function findFleetForwardingBypasses(tree: ts.SourceFile, source: string, file: string): string[] {
  if (file === "packages/daemon/src/daemon-host/fleet/forwarding-port.ts") return [];
  const violations: string[] = [];
  const add = (node: ts.Node, fingerprint: string) =>
    violations.push(
      `${file}:${lineAt(source, node.getStart(tree))}: forwarding construction ${fingerprint} is outside ForwardingPort`,
    );
  const propName = (node: any) => node.name?.getText(tree).replace(/^["']|["']$/gu, "");
  const scopeText = (node: ts.Node) => {
    let parent: ts.Node | undefined = node.parent;
    while (parent && !ts.isFunctionLike(parent) && !ts.isSourceFile(parent)) parent = parent.parent;
    return parent?.getText(tree) ?? source;
  };
  const forwardingUse = (node: ts.Node) =>
    /\b(?:payload\s*\.\s*action\s*=|runFleetEdgeTask\s*\(|runFleet(?:Task|Schedule|Runtime|Write)[A-Za-z]*Client\s*\(|forward\s*\(|edgeRuntimeFor\s*\(|fleet[.-](?:task|doc|runtime|schedule))/u.test(
      scopeText(node),
    );
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node)) return;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
      const typeOnly = ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly;
      if (bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings)) && !typeOnly) {
        for (const binding of bindings.elements) {
          if (!binding.isTypeOnly && (binding.propertyName ?? binding.name).text === "runFleetEdgeTask") {
            add(binding, "forwardingTransportDependency");
          }
        }
      }
      return;
    }
    if (
      (ts.isPropertyAccessExpression(node) && node.name.text === "runFleetEdgeTask") ||
      (ts.isElementAccessExpression(node) && (node.argumentExpression as any)?.text === "runFleetEdgeTask") ||
      (ts.isBindingElement(node) && ((node.propertyName as any) ?? node.name).text === "runFleetEdgeTask")
    ) {
      add(node, "forwardingTransportDependency");
    }
    const callee = ts.isCallExpression(node)
      ? ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : node.expression.getText(tree)
      : undefined;
    if (callee === "runFleetEdgeTask") add(node, "forwardingTransportCall");
    if (FORWARDING_BOUNDARY_SOURCES.has(file)) {
      ts.forEachChild(node, visit);
      return;
    }
    if (ts.isCallExpression(node)) {
      if (callee === "edgeRuntimeFor") add(node, "edgeRuntimeFor");
      if (callee === "readFleetEdgeConfig" && forwardingUse(node)) add(node, "readFleetEdgeConfig");
      if (callee && /^(?:readFileSync|readFile)$/u.test(callee) && /fleet-edge\.json/u.test(node.getText(tree))) {
        add(node, "directFleetEdgeFileRead");
      }
    }
    if (ts.isObjectLiteralExpression(node)) {
      const properties = new Map(node.properties.map((p) => [propName(p), p]));
      const kind = properties.get("kind");
      const schema = properties.get("schema");
      const wireCall =
        file === "packages/daemon/src/daemon-host/fleet/peer.ts" &&
        ts.isCallExpression(node.parent) &&
        node.parent.expression.getText(tree) === "session.request";
      if (
        kind &&
        ts.isPropertyAssignment(kind) &&
        /^fleet-(?:task|doc|runtime|schedule)$/u.test((kind.initializer as any).text ?? "")
      ) {
        add(kind, "fleetRequestEnvelope");
      }
      if (
        schema &&
        ts.isPropertyAssignment(schema) &&
        /^fleet\.(?:task|doc|runtime|schedule)\.(?![^/]*result\/)[^/]+\/v\d+$/u.test(
          (schema.initializer as any).text ?? "",
        ) &&
        !wireCall
      ) {
        add(schema, "fleetRequestEnvelope");
      }
      if (
        properties.has("credential") &&
        ["accessToken", "executionCredential", "identityAuthorization"].some((k) => properties.has(k))
      ) {
        add(node, "forwardingCredentialAssembly");
      }
    }
    if ((ts.isIfStatement(node) || ts.isConditionalExpression(node)) && forwardingUse(node)) {
      const condition = ts.isIfStatement(node) ? node.expression : node.condition;
      for (const field of ["fromFile", "bodyFile", "idsFile"]) {
        if (new RegExp(`\\b${field}\\b`, "u").test(condition.getText(tree))) {
          add(node, ts.isIfStatement(node) ? `${field}SpecialCase` : "fileInputConditional");
        }
      }
    }
    if (ts.isConditionalExpression(node) || ts.isIfStatement(node) || ts.isSwitchStatement(node)) {
      const condition = ts.isConditionalExpression(node) ? node.condition : node.expression;
      if (
        /\b(?:action|command)(?:\.action)?\.kind/u.test(condition.getText(tree)) &&
        /["'`]fleet-(?:task|doc|runtime|schedule)["'`]|["'`]fleet\.(?:task|doc|runtime|schedule)\.[^"'`/\r\n]+["'`]/u.test(
          node.getText(tree),
        )
      ) {
        add(node, "fleetMethodByDiscriminant");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return violations;
}

export function checkFleetTransferBoundaryWithContext(ctx: OntologyVerifyContext): string[] {
  const errors: string[] = [];
  const allTs = ctx.listFiles(["packages/daemon/src", "packages/cli/src/daemon"]).filter((f) => f.endsWith(".ts"));
  const fleetFiles = allTs.filter((f) => FLEET_ROOTS.some((r) => f.startsWith(r)));
  fleetFiles.push("packages/daemon/src/daemon-host/daemon-host-repository-api.ts");
  for (const rel of fleetFiles) {
    if (!ctx.hasFile(rel)) {
      errors.push(`${rel}: Fleet transport source is missing`);
      continue;
    }
    const source = ctx.readText(rel);
    if ((rel.endsWith("peer.ts") || rel.endsWith("center-transport.ts")) && !source.includes("encodeFleetFrames")) {
      errors.push(`${rel}: command writes must pass through encodeFleetFrames`);
    }
    errors.push(...findFleetTransferBypasses(source, rel));
  }
  const diskCache = activeSharedScanContext(ctx.rootDir)
    ? readPerFileDiskCache(ctx.rootDir, "ontology-fleet-v1.json")
    : null;
  let cacheDirty = false;
  const fwdFiles = allTs.filter(
    (f) => f.startsWith("packages/cli/src/daemon/") || f.startsWith("packages/daemon/src/"),
  );
  for (const rel of fwdFiles) {
    const text = ctx.readText(rel);
    if (
      !text.includes("runFleetEdgeTask") &&
      !text.includes("edgeRuntimeFor") &&
      !text.includes("readFleetEdgeConfig") &&
      !text.includes("fleet-edge.json") &&
      !text.includes("fleet-") &&
      !text.includes("fleet.") &&
      !text.includes("credential") &&
      !text.includes("fromFile") &&
      !text.includes("bodyFile") &&
      !text.includes("idsFile")
    ) {
      continue;
    }
    const digest = diskCache ? sha256("sha256", text) : null;
    if (diskCache && digest && diskCache[rel]?.digest === digest && Array.isArray(diskCache[rel].errors)) {
      errors.push(...diskCache[rel].errors);
      continue;
    }
    const fileErrors = findFleetForwardingBypasses(ctx.getSourceFile(rel), text, rel);
    errors.push(...fileErrors);
    if (diskCache && digest) {
      diskCache[rel] = { digest, errors: fileErrors };
      cacheDirty = true;
    }
  }
  if (diskCache && cacheDirty) writePerFileDiskCache(ctx.rootDir, "ontology-fleet-v1.json", diskCache);
  return errors;
}
