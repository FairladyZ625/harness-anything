import { hash as sha256 } from "node:crypto";
import ts from "typescript";
import { activeSharedScanContext } from "../gates/shared-scan-context.mjs";
import { TEST_OR_FIXTURE_RE, type OntologyVerifyContext } from "./context.ts";
import { readPerFileDiskCache, writePerFileDiskCache } from "./scan-cache.ts";

const AUTHORED_DOCUMENT_EVENT_FAMILY = Object.freeze({
  schema: "authored-document-event/v1",
  owner: "document",
  writers: Object.freeze(["packages/kernel/src/domain/authored-document.ts"]),
  types: Object.freeze(["authored_document_registered", "authored_document_revised", "authored_document_retired"]),
});

const SOURCE_FILE = /\.(?:ts|tsx|mts|js|jsx|mjs)$/u;
const DYNAMIC_EVENT_TYPE = "<dynamic>";
const AMBIGUOUS_PREFIX = "<ambiguous-prefix>";

export interface EventFamily {
  readonly schema: string;
  readonly owner: string;
  readonly writers: readonly string[];
  readonly types: readonly string[] | null;
}

export interface AggregateEventSite {
  readonly schema: string;
  readonly path: string;
  readonly form: string;
  readonly eventType: string;
  readonly line: number;
  readonly column: number;
}

export function aggregateEventFamiliesFromSnapshot(
  snapshot: any,
  legacyFamilies: readonly EventFamily[] = [AUTHORED_DOCUMENT_EVENT_FAMILY],
): readonly EventFamily[] {
  const storesByKind = new Map<string, any[]>(
    (snapshot.stateStores ?? []).map(({ kind, stateStores }: any) => [
      kind,
      Array.isArray(stateStores) ? stateStores : [],
    ]),
  );
  const families = new Map<string, EventFamily>();
  for (const { schema, owner } of snapshot.canonicalEvents ?? []) {
    const stores = (storesByKind.get(owner) ?? []).filter(
      (store) =>
        store?.role === "authority" &&
        store.medium?.kind === "canonical-event" &&
        store.medium.schema === schema &&
        Array.isArray(store.medium.writers) &&
        store.medium.writers.length > 0,
    );
    if (stores.length === 0) {
      throw new Error(
        `canonical event schema ${schema} has no authority canonical-event state store with writers on kind ${owner}`,
      );
    }
    const writers = [...new Set(stores.flatMap((store) => store.medium.writers as string[]))];
    const types = stores.some((store) => store.medium.types?.includes("*"))
      ? null
      : Object.freeze([...new Set(stores.flatMap((store) => (store.medium.types ?? []) as string[]))]);
    families.set(schema, Object.freeze({ schema, owner, writers: Object.freeze(writers), types }));
  }
  for (const family of legacyFamilies) {
    if (families.has(family.schema)) continue;
    families.set(family.schema, family);
  }
  return Object.freeze([...families.values()]);
}

function buildEventTypeIndex(families: readonly EventFamily[]) {
  const exact = new Map<string, string>();
  const prefixes = new Map<string, Set<string>>();
  for (const family of families) {
    for (const eventType of family.types ?? []) {
      exact.set(eventType, family.schema);
      const separator = eventType.indexOf("_");
      if (separator <= 0) continue;
      const prefix = eventType.slice(0, separator + 1);
      const candidates = prefixes.get(prefix) ?? new Set<string>();
      candidates.add(family.schema);
      prefixes.set(prefix, candidates);
    }
  }
  return {
    schemaFor(eventType: string): string | null {
      const declared = exact.get(eventType);
      if (declared !== undefined) return declared;
      const separator = eventType.indexOf("_");
      if (separator <= 0) return null;
      const candidates = prefixes.get(eventType.slice(0, separator + 1));
      if (candidates === undefined) return null;
      return candidates.size === 1 ? [...candidates][0] : AMBIGUOUS_PREFIX;
    },
  };
}

function propertyName(node: ts.PropertyName | undefined): string | null {
  return node !== undefined && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ? node.text : null;
}

function hasSchemaProperty(node: ts.Node): boolean {
  return ts.isObjectLiteralExpression(node) && node.properties.some((p) => propertyName(p.name) === "schema");
}

function parameterEventTypes(node: ts.Node, name: string): string[] {
  let scope: ts.Node | undefined = node.parent;
  while (scope && !ts.isFunctionLike(scope)) scope = scope.parent;
  const parameter = (scope as ts.FunctionLikeDeclaration | undefined)?.parameters.find(
    (p) => ts.isIdentifier(p.name) && p.name.text === name,
  );
  if (!parameter?.type) return [];
  const variants = ts.isUnionTypeNode(parameter.type) ? parameter.type.types : [parameter.type];
  return variants.every((v) => ts.isLiteralTypeNode(v) && ts.isStringLiteralLike(v.literal))
    ? variants.map((v) => (v as ts.LiteralTypeNode).literal.text)
    : [];
}

export function checkAggregateEventSitesWithContext(ctx: OntologyVerifyContext): {
  violations: string[];
  siteCount: number;
} {
  const families = aggregateEventFamiliesFromSnapshot(ctx.getStateAuthoritySnapshot());
  if (families.length === 0) {
    throw new Error("Aggregate event construction: at least one registered event family is required");
  }
  const schemaNames = new Set(families.map((f) => f.schema));
  const typeIndex = buildEventTypeIndex(families);
  const files = ctx
    .listFiles(["packages"])
    .filter((rel) => SOURCE_FILE.test(rel) && /(?:^|\/)src\//u.test(rel) && !TEST_OR_FIXTURE_RE.test(rel));
  if (files.length === 0) {
    throw new Error("Aggregate event construction: required scan root packages has no source files");
  }

  const familiesDigest = sha256("sha256", JSON.stringify(families));
  const diskCache = activeSharedScanContext(ctx.rootDir)
    ? readPerFileDiskCache(ctx.rootDir, "ontology-agg-v1.json")
    : null;
  const cacheRows: Record<string, any> =
    diskCache && diskCache.__familiesDigest === familiesDigest ? diskCache : { __familiesDigest: familiesDigest };
  let cacheDirty = diskCache !== null && diskCache.__familiesDigest !== familiesDigest;

  const sites: AggregateEventSite[] = [];
  for (const rel of files) {
    const body = ctx.readText(rel);
    if (!body.includes("type") && !body.includes("Envelope")) continue;
    const digest = diskCache ? sha256("sha256", body) : null;
    if (diskCache && digest) {
      const hit = cacheRows[rel];
      if (hit && hit.digest === digest && Array.isArray(hit.sites)) {
        sites.push(...hit.sites);
        continue;
      }
    }
    const source = ctx.getSourceFile(rel);
    const fileSites: AggregateEventSite[] = [];
    const add = (node: ts.Node, schema: string, form: string, eventType: string) => {
      const point = source.getLineAndCharacterOfPosition(node.getStart(source));
      const site = { schema, path: rel, form, eventType, line: point.line + 1, column: point.character + 1 };
      fileSites.push(site);
      sites.push(site);
    };
    const visit = (node: ts.Node): void => {
      if (
        ts.isPropertyAssignment(node) &&
        propertyName(node.name) === "schema" &&
        ts.isStringLiteralLike(node.initializer) &&
        schemaNames.has(node.initializer.text) &&
        ts.isObjectLiteralExpression(node.parent)
      ) {
        const typeProp = node.parent.properties.find((c) => propertyName(c.name) === "type");
        if (typeProp) {
          if (ts.isPropertyAssignment(typeProp) && ts.isStringLiteralLike(typeProp.initializer)) {
            add(node, node.initializer.text, "literal-type", typeProp.initializer.text);
          } else {
            add(node, node.initializer.text, "dynamic-event", DYNAMIC_EVENT_TYPE);
          }
        }
      }
      if (
        ts.isPropertyAssignment(node) &&
        propertyName(node.name) === "type" &&
        ts.isStringLiteralLike(node.initializer) &&
        !hasSchemaProperty(node.parent)
      ) {
        const schema = typeIndex.schemaFor(node.initializer.text);
        if (schema) add(node, schema, "literal-type", node.initializer.text);
      }
      if (
        (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
        propertyName(node.name) === "type" &&
        ts.isObjectLiteralExpression(node.parent) &&
        !hasSchemaProperty(node.parent) &&
        node.parent.properties.some(ts.isSpreadAssignment) &&
        node.parent.properties.some((p) => propertyName(p.name) === "payload")
      ) {
        const identifier = ts.isShorthandPropertyAssignment(node) ? node.name : node.initializer;
        if (ts.isIdentifier(identifier)) {
          const schemas = new Set(
            parameterEventTypes(node, identifier.text).map(typeIndex.schemaFor).filter(Boolean) as string[],
          );
          for (const schema of schemas) add(node, schema, "dynamic-event", DYNAMIC_EVENT_TYPE);
        }
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /[Ee]nvelope$/u.test(node.expression.text)) {
        const eventType = node.arguments[1];
        if (eventType && ts.isStringLiteralLike(eventType)) {
          const schema = typeIndex.schemaFor(eventType.text);
          if (schema) add(eventType, schema, "envelope-call", eventType.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (diskCache && digest) {
      cacheRows[rel] = { digest, sites: fileSites };
      cacheDirty = true;
    }
  }
  if (diskCache && cacheDirty) {
    writePerFileDiskCache(ctx.rootDir, "ontology-agg-v1.json", cacheRows);
  }

  const findings: string[] = [];
  const owners = new Map<string, string>();
  for (const family of families) {
    for (const eventType of family.types ?? []) {
      const previous = owners.get(eventType);
      if (previous !== undefined && previous !== family.schema) {
        findings.push(
          `event type ${eventType} is declared by both ${previous} and ${family.schema}; one type has one owner`,
        );
      }
      owners.set(eventType, family.schema);
    }
  }
  const bySchema = new Map(families.map((f) => [f.schema, f]));
  const constructors = new Set<string>();
  for (const site of sites) {
    const key = `${site.schema}|${site.path}|${site.form}|${site.eventType}`;
    const family = bySchema.get(site.schema);
    const location = `${site.path}:${site.line}:${site.column}`;
    if (!family) {
      findings.push(`${key}: schema does not resolve to a registered aggregate event family (${location})`);
      continue;
    }
    if (site.eventType !== DYNAMIC_EVENT_TYPE && family.types !== null && !family.types.includes(site.eventType)) {
      findings.push(`${key}: event type ${site.eventType} is not declared by schema ${site.schema} (${location})`);
    }
    if (family.writers.some((w) => site.path === w || site.path.startsWith(w.endsWith("/") ? w : `${w}/`))) {
      const ctor = `${site.schema}|${site.form}|${site.eventType}`;
      if (family.types !== null && constructors.has(ctor)) {
        findings.push(`${key}: duplicate aggregate constructor; use the existing entry (${location})`);
      }
      constructors.add(ctor);
    } else {
      findings.push(
        `${key}: aggregate event construction is outside the declared writers of ${family.owner} for ${site.schema} (${location})`,
      );
    }
  }
  return { violations: findings, siteCount: sites.length };
}
