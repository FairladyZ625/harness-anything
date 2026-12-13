import ts from "typescript";
import { directObjectStringProperties, findVariable, lineNumber } from "../gates/ontology-gate-lib.mjs";
import type { OntologyVerifyContext } from "./context.ts";

const entityRefPath = "packages/kernel/src/domain/entity-ref.ts";
const declarationPath = "packages/kernel/src/domain/action-declaration.ts";

const STORE_ROLES = new Set(["authority", "replica", "projection", "spool", "operational"]);
const STORE_RESIDENCIES = new Set(["canonical", "runtime-local", "host-local"]);
const MEDIUM_KINDS = new Set([
  "journal",
  "sqlite-table",
  "sqlite-database",
  "postgres-table",
  "postgres-database",
  "filesystem-store",
  "canonical-event",
  "shared-cache",
  "host-operational",
]);
const STORE_FIELDS = new Set([
  "id",
  "owner",
  "role",
  "residency",
  "medium",
  "vocabulary",
  "source",
  "freshness",
  "invalidation",
  "reader",
  "purpose",
  "writerApi",
  "projection",
]);
const HOST_OPERATIONAL: Record<string, { recordSchema: string; writerApi: string }> = {
  "process-lock": { recordSchema: "host-process-lock/v1", writerApi: "withHostProcessLock" },
  "diagnostic-log": { recordSchema: "host-diagnostic-line/v1", writerApi: "appendHostDiagnostic" },
};
const FRESHNESS_CURSORS = new Set(["revision", "watermark", "generation", "none"]);
const INVALIDATIONS = new Set(["event-push", "fence-on-read", "rebuild-on-start"]);

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function stringLiterals(node: ts.TypeNode): string[] {
  if (ts.isUnionTypeNode(node)) return node.types.flatMap(stringLiterals);
  return ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal) ? [node.literal.text] : [];
}

function validateOperationalStore(store: any, kinds: Set<string>, findings: string[]): void {
  if (store.owner !== "host" || !kinds.has("host")) {
    findings.push(`${store.id}: operational stores are reserved for the host kind`);
    return;
  }
  const expected = HOST_OPERATIONAL[store.purpose];
  const allowed = new Set(["id", "owner", "role", "purpose", "residency", "medium", "vocabulary", "writerApi"]);
  if (!expected || store.id !== `host.${store.purpose}` || store.residency !== "host-local") {
    findings.push(`${store.id}: unknown host operational purpose`);
    return;
  }
  if (Object.keys(store).some((k) => !allowed.has(k))) {
    findings.push(`${store.id}: host operational store has unsupported fields`);
  }
  if (
    store.medium?.kind !== "host-operational" ||
    store.medium.recordSchema !== expected.recordSchema ||
    store.medium.purpose !== store.purpose ||
    store.writerApi !== expected.writerApi
  ) {
    findings.push(`${store.id}: host operational schema/helper does not match its fixed purpose`);
  }
}

export function auditKindAuthorityWithContext(ctx: OntologyVerifyContext): {
  canonicalKinds: string[];
  findings: string[];
} {
  const snapshot = ctx.getStateAuthoritySnapshot();
  const canonicalKinds = [...new Set<string>(snapshot.kinds)].sort();
  const kinds = new Set(canonicalKinds);
  const findings: string[] = [];

  // 1. Action coverage
  const declared = new Map<string, any>(snapshot.declarations.map((entry: any) => [entry.kind, entry]));
  const generated = new Set<string>(snapshot.artifactIngress);
  const ingress = new Set<string>(snapshot.ingress.map((entry: any) => entry.kind));
  for (const effect of snapshot.effects) {
    const label = `${effect.kind}/${effect.action}`;
    if (declared.has(effect.ingress) || generated.has(effect.ingress)) {
      if (!ingress.has(effect.ingress))
        findings.push(`${label}: durable effect ${effect.ingress} has no protocol ingress`);
    } else if (!(effect.implementation === "compiled-event" && declared.has(effect.policyAction))) {
      findings.push(`${label}: durable effect ${effect.ingress} has no ActionDeclaration`);
    }
  }
  for (const kind of [...ingress].sort()) {
    if (!declared.has(kind) && !generated.has(kind)) {
      findings.push(`${kind}: protocol ingress has no ActionDeclaration (${declarationPath})`);
    }
  }
  for (const entry of snapshot.declarations) {
    if (entry.executionClass !== "repo-read" && !ingress.has(entry.kind)) {
      findings.push(
        `${entry.kind}: declared ${entry.residency} ${entry.executionClass} action has no protocol ingress`,
      );
    }
  }

  // 2. State store authority
  for (const contract of snapshot.stateStores ?? []) {
    if (!Array.isArray(contract.stateStores))
      findings.push(`${contract.kind}: declare stateStores: [] in EntityKindContract`);
  }
  const stores = (snapshot.stateStores ?? []).flatMap(({ kind, stateStores }: any) =>
    (Array.isArray(stateStores) ? stateStores : []).map((store: any) => ({ ...store, owner: kind })),
  );
  const byId = new Map<string, any>();
  for (const store of stores) {
    if (!store || typeof store !== "object") {
      findings.push("stateStores contains a non-object declaration");
      continue;
    }
    if (typeof store.id !== "string" || store.id.length === 0) findings.push("state store id must be non-empty");
    else if (byId.has(store.id)) findings.push(`state store id ${store.id} is declared by multiple kinds`);
    else byId.set(store.id, store);
    if (!STORE_ROLES.has(store.role)) findings.push(`${store.id ?? "<unknown>"}: state store role is invalid`);
    if (!STORE_RESIDENCIES.has(store.residency))
      findings.push(`${store.id ?? "<unknown>"}: state store residency is invalid`);
    for (const key of Object.keys(store)) {
      if (!STORE_FIELDS.has(key)) findings.push(`${store.id ?? "<unknown>"}: unsupported state store field ${key}`);
    }
    if (!Array.isArray(store.vocabulary) || store.vocabulary.some((e: any) => typeof e !== "string")) {
      findings.push(`${store.id ?? "<unknown>"}: vocabulary must be a string array`);
    }
    if (
      !store.medium ||
      typeof store.medium !== "object" ||
      Array.isArray(store.medium) ||
      !MEDIUM_KINDS.has(store.medium.kind)
    ) {
      findings.push(`${store.id ?? "<unknown>"}: state store medium is invalid`);
    } else {
      const allowedMediumFields: Record<string, Set<string>> = {
        journal: new Set(["kind", "recordSchema"]),
        "sqlite-table": new Set(["kind", "table"]),
        "sqlite-database": new Set(["kind", "module", "tables"]),
        "postgres-table": new Set(["kind", "table"]),
        "postgres-database": new Set(["kind", "module", "tables"]),
        "filesystem-store": new Set(["kind", "module"]),
        "canonical-event": new Set(["kind", "schema", "types", "writers", "payloadField"]),
        "shared-cache": new Set(["kind", "adapter"]),
        "host-operational": new Set(["kind", "recordSchema", "purpose"]),
      };
      for (const key of Object.keys(store.medium)) {
        if (!allowedMediumFields[store.medium.kind].has(key))
          findings.push(`${store.id}: unsupported medium field ${key}`);
      }
    }
    if (store.medium?.kind === "canonical-event") {
      if (
        !nonEmptyString(store.medium.schema) ||
        !Array.isArray(store.medium.types) ||
        store.medium.types.length === 0 ||
        store.medium.types.some((t: any) => !nonEmptyString(t))
      ) {
        findings.push(`${store.id}: canonical-event medium requires schema and types`);
      }
      if (
        store.role === "authority" &&
        (!Array.isArray(store.medium.writers) ||
          store.medium.writers.length === 0 ||
          store.medium.writers.some((w: any) => !nonEmptyString(w)))
      ) {
        findings.push(`${store.id}: canonical-event medium requires writers`);
      }
      if (store.role !== "authority" && store.role !== "projection")
        findings.push(`${store.id}: canonical-event medium must be authority or projection`);
      if (
        store.role === "projection" &&
        (!nonEmptyString(store.medium.payloadField) || Object.hasOwn(store.medium, "writers"))
      ) {
        findings.push(`${store.id}: canonical-event projection requires payloadField and cannot declare writers`);
      }
      if (store.role === "authority" && Object.hasOwn(store.medium, "payloadField")) {
        findings.push(`${store.id}: canonical-event authority cannot declare payloadField`);
      }
    }
    if (store.medium?.kind === "journal" && !nonEmptyString(store.medium.recordSchema))
      findings.push(`${store.id}: journal medium requires recordSchema`);
    if (["sqlite-table", "postgres-table"].includes(store.medium?.kind) && !nonEmptyString(store.medium.table)) {
      findings.push(`${store.id}: ${store.medium.kind} medium requires table`);
    }
    if (["sqlite-database", "postgres-database", "filesystem-store"].includes(store.medium?.kind)) {
      if (!/^packages\/[^/]+\/src\/.+\.[cm]?[jt]sx?$/u.test(String(store.medium.module ?? ""))) {
        findings.push(`${store.id}: ${store.medium.kind} medium requires an exact source module`);
      }
      if (store.role !== "authority" && store.role !== "projection")
        findings.push(`${store.id}: ${store.medium.kind} medium must be authority or projection`);
    }
    if (["sqlite-database", "postgres-database"].includes(store.medium?.kind)) {
      const tables = store.medium.tables;
      if (
        !Array.isArray(tables) ||
        tables.some((t: any) => !nonEmptyString(t)) ||
        new Set(tables).size !== tables.length
      ) {
        findings.push(`${store.id}: ${store.medium.kind} medium requires an explicit unique table list`);
      }
    }
    if (store.medium?.kind === "shared-cache") {
      if (!/^[^#\s]+#[^#\s]+$/u.test(String(store.medium.adapter ?? "")))
        findings.push(`${store.id}: shared-cache medium requires an exact module#export adapter`);
      if (store.role !== "replica" && store.role !== "projection")
        findings.push(`${store.id}: shared-cache must be a replica or projection`);
    }
    if (store.role === "replica" || store.role === "projection") {
      if (
        !store.source ||
        typeof store.source !== "object" ||
        Array.isArray(store.source) ||
        !nonEmptyString(store.source.kind) ||
        !nonEmptyString(store.source.store)
      ) {
        findings.push(`${store.id}: ${store.role} requires source kind/store`);
      }
      if (
        !store.freshness ||
        typeof store.freshness !== "object" ||
        Array.isArray(store.freshness) ||
        !FRESHNESS_CURSORS.has(store.freshness.cursor)
      ) {
        findings.push(`${store.id}: ${store.role} requires freshness cursor`);
      }
      if (
        typeof store.invalidation !== "string" ||
        (!INVALIDATIONS.has(store.invalidation) && !/^ttl:[1-9]\d*$/u.test(store.invalidation))
      ) {
        findings.push(`${store.id}: ${store.role} requires a supported invalidation policy`);
      }
      if (
        store.freshness?.cursor === "none" &&
        store.invalidation !== "rebuild-on-start" &&
        !/^ttl:[1-9]\d*$/u.test(String(store.invalidation))
      ) {
        findings.push(`${store.id}: freshness none requires rebuild-on-start or ttl invalidation`);
      }
      if (!nonEmptyString(store.reader)) findings.push(`${store.id}: ${store.role} requires reader`);
    }
    if (Object.hasOwn(store, "source") && store.role !== "replica" && store.role !== "projection") {
      findings.push(`${store.id}: source is only valid for replica or projection stores`);
    }
    if (
      (Object.hasOwn(store, "freshness") || Object.hasOwn(store, "invalidation") || Object.hasOwn(store, "reader")) &&
      store.role !== "replica" &&
      store.role !== "projection"
    ) {
      findings.push(`${store.id}: freshness, invalidation, and reader are only valid for replica or projection stores`);
    }
    if (Object.hasOwn(store, "projection")) {
      const proj = store.projection;
      if (
        store.role !== "projection" ||
        !proj ||
        typeof proj !== "object" ||
        Array.isArray(proj) ||
        store.medium?.kind !== "canonical-event" ||
        !nonEmptyString(proj.payloadField) ||
        !Array.isArray(proj.types) ||
        proj.types.length === 0 ||
        proj.types.some((t: any) => !nonEmptyString(t)) ||
        proj.payloadField !== store.medium.payloadField ||
        JSON.stringify(proj.types) !== JSON.stringify(store.medium.types)
      ) {
        findings.push(`${store.id}: canonical-event projection must match its medium payloadField and types`);
      }
    }
    if (store.role === "operational") validateOperationalStore(store, kinds, findings);
    else if (store.owner === "host") findings.push(`${store.id}: host stores must use the operational role`);
    if ((Object.hasOwn(store, "purpose") || Object.hasOwn(store, "writerApi")) && store.role !== "operational") {
      findings.push(`${store.id}: purpose and writerApi are only valid for operational stores`);
    }
  }
  for (const store of stores) {
    if ((store.role !== "replica" && store.role !== "projection") || !store.source) continue;
    if (!kinds.has(store.source.kind)) findings.push(`${store.id}: source kind ${store.source.kind} does not exist`);
    const src = byId.get(store.source.store);
    if (!src) findings.push(`${store.id}: source store ${store.source.store} does not exist`);
    else if (src.role !== "authority")
      findings.push(`${store.id}: source store ${store.source.store} must be authority`);
    else if (src.owner !== store.source.kind)
      findings.push(
        `${store.id}: source store ${store.source.store} is owned by ${src.owner}, not ${store.source.kind}`,
      );
  }
  const canonicalSchemas = new Set<string>();
  for (const event of snapshot.canonicalEvents ?? []) {
    if (typeof event.schema !== "string") {
      findings.push("canonical event schema is missing schema");
      continue;
    }
    if (typeof event.owner !== "string" || event.owner.length === 0) {
      findings.push(`${event.schema}: canonical event schema has no owner`);
      continue;
    }
    if (!kinds.has(event.owner)) findings.push(`${event.schema}: owner kind ${event.owner} does not exist`);
    const owned = stores.some(
      (s: any) => s.owner === event.owner && s.medium?.kind === "canonical-event" && s.medium.schema === event.schema,
    );
    if (!owned) findings.push(`${event.schema}: owner ${event.owner} has no matching canonical-event state store`);
    if (canonicalSchemas.has(event.schema))
      findings.push(`${event.schema}: canonical event schema is registered more than once`);
    canonicalSchemas.add(event.schema);
  }
  const hostStores = stores.filter(({ owner }: any) => owner === "host");
  const expectedHostStores = Object.keys(HOST_OPERATIONAL)
    .map((p) => `host.${p}`)
    .sort();
  const actualHostStores = hostStores.map(({ id }: any) => id).sort();
  if (!kinds.has("host")) findings.push("entityKindContracts must register the host aggregate");
  if (JSON.stringify(actualHostStores) !== JSON.stringify(expectedHostStores)) {
    findings.push(`host aggregate must declare exactly ${expectedHostStores.join(" and ")}`);
  }

  // 3. EntityRef registry-external kind tables
  if (ctx.hasFile(entityRefPath)) {
    const refSource = ctx.getSourceFile(entityRefPath);
    const authorities = findVariable(refSource, "entityKindRefAuthorities");
    if (authorities?.initializer) {
      const tblKinds = [
        ...new Set(directObjectStringProperties(authorities.initializer, "kind").map(({ value }: any) => value)),
      ].sort();
      findings.push(
        `${entityRefPath}:${lineNumber(refSource, authorities.getStart(refSource))} entityKindRefAuthorities = [${tblKinds.join(", ")}]`,
      );
    }
    const refKind = refSource.statements.find(
      (s): s is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(s) && s.name.text === "EntityRefKind",
    );
    const specialKinds = refKind ? [...new Set(stringLiterals(refKind.type))].sort() : [];
    if (refKind && specialKinds.length > 0) {
      findings.push(
        `${entityRefPath}:${lineNumber(refSource, refKind.getStart(refSource))} EntityRefKind special cases = [${specialKinds.join(", ")}]`,
      );
    }
  }

  return { canonicalKinds, findings };
}
