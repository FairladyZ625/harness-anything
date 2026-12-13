import type { OntologyVerifyContext } from "./context.ts";

const RETIRED_REVERSE_TRIPLES = [
  { sourceKind: "fact", type: "supports", targetKind: "decision", mirrorOf: "decision --evidenced-by--> fact" },
  { sourceKind: "fact", type: "invalidated-by", targetKind: "decision", mirrorOf: "decision --refuted-by--> fact" },
  { sourceKind: "task", type: "blocks", targetKind: "task", mirrorOf: "task --depends-on--> task" },
];
const RETIRED_ALIAS_COMPARISON = /(?:===|!==|==|!=)\s*["']invalidated-by["']|\bcase\s+["']invalidated-by["']/u;
const SOURCE_FILE = /\.(?:ts|tsx|mts|js|jsx|mjs)$/u;

export async function checkRelationCanonicalDirection(ctx: OntologyVerifyContext): Promise<string[]> {
  const allowlist = await ctx.importRepoModule("packages/kernel/src/domain/entity-relation.ts");
  const direction = await ctx.importRepoModule("packages/kernel/src/domain/relation-direction.ts");
  const guiMirror = await ctx.importRepoModule("packages/gui/src/renderer/model/relation-direction.ts");
  const {
    canonicalRelationDirections,
    isAllowedRelationKindTriple,
    relationEndpointKinds,
    relationTypes,
    incomingRelations,
  } = { ...allowlist, ...direction };
  const guiIncomingRelations = guiMirror.incomingRelations;
  const findings: string[] = [];

  // 1. Registry shape
  const seen = new Set<string>();
  for (const [index, dir] of canonicalRelationDirections.entries()) {
    const cell = `${dir.sourceKind} --${dir.type}--> ${dir.targetKind}`;
    if (seen.has(cell)) findings.push(`canonicalRelationDirections: duplicate registry row ${cell}`);
    seen.add(cell);
    for (const field of ["type", "sourceKind", "targetKind", "reads", "registration"]) {
      if (typeof dir[field] !== "string" || dir[field].trim() === "") {
        findings.push(`canonicalRelationDirections[${index}]: ${field} must be a non-empty string`);
      }
    }
    if (!["ratified", "unregistered", "derived"].includes(dir.registration)) {
      findings.push(`${cell}: registration must be "ratified", "unregistered", or "derived"`);
    }
    if (!relationEndpointKinds.includes(dir.sourceKind) || !relationEndpointKinds.includes(dir.targetKind)) {
      findings.push(`${cell}: endpoint kinds must come from the canonical BaseEntity Relation endpoint authority`);
    }
  }
  if (canonicalRelationDirections.length === 0) findings.push("canonicalRelationDirections: registry is empty");

  // 2. Direction bijection
  const registered = new Set(
    canonicalRelationDirections
      .filter((d: any) => d.registration !== "derived")
      .map((d: any) => `${d.sourceKind}|${d.type}|${d.targetKind}`),
  );
  for (const sourceKind of relationEndpointKinds) {
    for (const type of relationTypes) {
      for (const targetKind of relationEndpointKinds) {
        const cell = `${sourceKind}|${type}|${targetKind}`;
        const allowed = isAllowedRelationKindTriple(sourceKind, type, targetKind);
        if (allowed !== registered.has(cell)) {
          findings.push(
            `${sourceKind} --${type}--> ${targetKind}: allowlist says ${allowed}, direction registry says ${registered.has(cell)}`,
          );
        }
      }
    }
  }

  // 3. Retired reverse triples & derived directions unwritable
  for (const triple of RETIRED_REVERSE_TRIPLES) {
    if (isAllowedRelationKindTriple(triple.sourceKind, triple.type, triple.targetKind)) {
      findings.push(
        `${triple.sourceKind} --${triple.type}--> ${triple.targetKind} must stay unwritable (mirror of ${triple.mirrorOf})`,
      );
    }
  }
  for (const dir of canonicalRelationDirections) {
    if (dir.registration === "derived" && isAllowedRelationKindTriple(dir.sourceKind, dir.type, dir.targetKind)) {
      findings.push(`${dir.sourceKind} --${dir.type}--> ${dir.targetKind} is derived-only and must stay unwritable`);
    }
    const alias = dir.replacedReverseAlias;
    if (alias && isAllowedRelationKindTriple(dir.targetKind, alias, dir.sourceKind)) {
      findings.push(`${dir.targetKind} --${alias}--> ${dir.sourceKind} must stay unwritable: retired reverse alias`);
    }
  }

  // 4. Reverse query & GUI mirror agreement
  const kernelEdges: any[] = [];
  const rendererEdges: any[] = [];
  for (const dir of canonicalRelationDirections) {
    const source = `${dir.sourceKind}/probe-source`;
    const target = `${dir.targetKind}/probe-target`;
    const canonical = { source, target, type: dir.type };
    const reverse = { source: target, target: source, type: dir.type };
    const hits = incomingRelations(target, dir.type, [reverse, canonical]);
    if (hits.length !== 1 || hits[0] !== canonical) {
      findings.push(
        `incomingRelations must answer the reverse question for ${dir.sourceKind} --${dir.type}--> ${dir.targetKind}`,
      );
    }
    kernelEdges.push({ source, target, type: dir.type }, { source: target, target: source, type: dir.type });
    rendererEdges.push({ from: source, to: target, kind: dir.type }, { from: target, to: source, kind: dir.type });
  }
  for (const dir of canonicalRelationDirections) {
    const target = `${dir.targetKind}/probe-target`;
    const kernelHits = incomingRelations(target, dir.type, kernelEdges).map((e: any) => e.source);
    const rendererHits = guiIncomingRelations(target, dir.type, rendererEdges).map((e: any) => e.from);
    if (JSON.stringify(kernelHits) !== JSON.stringify(rendererHits)) {
      findings.push(`renderer reverse-query mirror disagrees with kernel for ${dir.type} at ${target}`);
    }
  }

  // 5. No retired alias reads
  for (const rel of ctx.listFiles(["packages"]).filter((f) => SOURCE_FILE.test(f))) {
    if (
      /(?:^|\/)(?:__fixtures__|fixtures|test|tests|e2e)\//u.test(rel) ||
      /\.(?:test|spec|vitest)\.[cm]?[jt]sx?$/u.test(rel)
    ) {
      continue;
    }
    if (RETIRED_ALIAS_COMPARISON.test(ctx.readText(rel))) {
      findings.push(
        `${rel}: reads or writes the retired invalidated-by alias; reverse questions must go through incomingRelations`,
      );
    }
  }
  return findings;
}
