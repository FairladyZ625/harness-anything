import kernel from "./action-source-facets/kernel.json" with { type: "json" };
import type { OntologyActionSources } from "./ontology-source.ts";

const actionMetadata = kernel.actions as Readonly<Record<string, Omit<OntologyActionSources, "sources">>>;

// Runtime code only reads kernel-owned action metadata (concurrency, technical, owner).
// Per-package source call-site shards under ./action-source-facets/*.json are loaded from disk
// on demand by static ontology/authorization gates, keeping runtime module graphs minimal.
const emptySources = Object.freeze([]);

export const actionSourceFacets: Readonly<Record<string, OntologyActionSources>> = Object.freeze(
  Object.fromEntries(
    Object.entries(actionMetadata).map(([kind, metadata]) => [
      kind,
      Object.freeze({ ...metadata, sources: emptySources }),
    ]),
  ),
);
