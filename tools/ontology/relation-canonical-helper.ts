import type { OntologyVerifyContext } from "./context.ts";
import {
  checkDirectionBijection,
  checkDerivedDirectionsNotWritable,
  checkGuiMirrorAgreement,
  checkNoRetiredAliasReads,
  checkRegistryShape,
  checkRetiredReverseTriplesRefused,
  checkReverseQueryAgreement,
} from "../check-relation-canonical-direction.mjs";

export async function checkRelationCanonicalDirection(ctx: OntologyVerifyContext): Promise<string[]> {
  const allowlist = await ctx.importRepoModule("packages/kernel/src/domain/entity-relation.ts");
  const direction = await ctx.importRepoModule("packages/kernel/src/domain/relation-direction.ts");
  const guiMirror = await ctx.importRepoModule("packages/gui/src/renderer/model/relation-direction.ts");
  const modules = { ...allowlist, ...direction };
  return [
    ...checkRegistryShape(modules),
    ...checkDirectionBijection(modules),
    ...checkRetiredReverseTriplesRefused(modules),
    ...checkDerivedDirectionsNotWritable(modules),
    ...checkReverseQueryAgreement(modules),
    ...checkGuiMirrorAgreement(modules, guiMirror.incomingRelations),
    ...checkNoRetiredAliasReads(ctx.rootDir),
  ];
}
