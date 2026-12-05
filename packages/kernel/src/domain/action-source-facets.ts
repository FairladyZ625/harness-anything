import kernel from "./action-source-facets/kernel.json" with { type: "json" };
import { actionSourceShards } from "./action-source-facets.generated.ts";
import { facetRowsInOrder, type OrderedFacetRow } from "./ontology-facet-order.ts";
import type { OntologyActionSources, OntologySourceBinding } from "./ontology-source.ts";

type SourceRow = OrderedFacetRow<OntologySourceBinding>;
const actionMetadata = kernel.actions as Readonly<Record<string, Omit<OntologyActionSources, "sources">>>;
const shards = actionSourceShards as unknown as readonly {
  readonly sources: Readonly<Record<string, readonly SourceRow[]>>;
}[];

// Action metadata belongs to the kernel declarations; each call site belongs to its source package.
const sourcesByAction = new Map<string, SourceRow[]>(Object.keys(actionMetadata).map((kind) => [kind, []]));
for (const { sources } of shards) {
  for (const [kind, rows] of Object.entries(sources)) {
    const actionSources = sourcesByAction.get(kind);
    if (!actionSources) throw new Error(`Ontology source shard references undeclared action ${kind}`);
    actionSources.push(...rows);
  }
}

export const actionSourceFacets: Readonly<Record<string, OntologyActionSources>> = Object.freeze(
  Object.fromEntries(
    Object.entries(actionMetadata).map(([kind, metadata]) => [
      kind,
      Object.freeze({ ...metadata, sources: facetRowsInOrder(sourcesByAction.get(kind)!, (row) => row.candidateId) }),
    ]),
  ),
);
